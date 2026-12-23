"""Public SageMaker catalog, sizing and deployment previews."""

import shlex
from functools import partial, wraps
from pathlib import Path
from typing import Annotated, Any, Literal

from anyio import to_thread
from hf_aws.cli import recipe_sort_key
from hf_aws.errors import AwsError
from hf_aws.hf_mem import EstimateOptions, HfMemError
from hf_aws.planning import deployment_plan, estimate, load_catalog, projection
from hf_aws.recipes import (
    DEFAULT_RECIPE_SOURCE,
    benchmark_for_suite,
    read_recipe_catalog,
    select_recipe,
)
from huggingface_hub.errors import HTTPError
from huggingface_hub.utils import validate_repo_id
from mcp.server.fastmcp import FastMCP
from mcp.types import ToolAnnotations
from pydantic import AfterValidator, Field, PositiveInt


def public_model(value: str) -> str:
    validate_repo_id(value)
    if value.count("/") != 1 or Path(value).exists():
        raise ValueError("Use a public Hub model ID in owner/name format, not a local path")
    return value


Model = Annotated[
    str,
    Field(max_length=193, description="Public Hugging Face model ID (owner/name)"),
    AfterValidator(public_model),
]
Instance = Annotated[str, Field(pattern=r"^ml\.[a-z0-9-]+\.[a-z0-9]+$", max_length=64)]
Hours = Annotated[float, Field(gt=0, allow_inf_nan=False)]
Order = Literal["name", "context", "hourly-cost", "cost", "throughput", "ttft", "tpot"]
Suite = Literal["concurrency", "single-request", "sharegpt", "prefix", "long-prefill", "long-decode"]


def aws_recipes(
    model_id: Model | None = None,
    instance_type: Instance | None = None,
    order_by: Order | None = None,
    benchmark_suite: Suite = "concurrency",
    offset: Annotated[int, Field(ge=0)] = 0,
    limit: Annotated[int, Field(ge=1, le=50)] = 20,
) -> dict[str, Any]:
    """List models with optimized SageMaker deployments or compare recipes for one model. Sort by hourly-cost for USD/hour or cost for USD per million output tokens. Missing benchmarks sort last."""
    if not model_id and (order_by or benchmark_suite != "concurrency"):
        raise ValueError("Specify model_id to compare recipes")
    catalog = read_recipe_catalog(DEFAULT_RECIPE_SOURCE, token=None)
    rows = []
    if model_id is None:
        for model, recipes in sorted(catalog.items()):
            count = sum(instance_type is None or instance_type in r.instance_types for r in recipes.values())
            if count:
                rows.append({"model_id": model, "recipe_count": count})
    elif options := catalog.get(model_id):
        primary = select_recipe(options, None, None, model_id)
        for name, option in options.items():
            if instance_type and instance_type not in option.instance_types:
                continue
            metadata = option.metadata
            rows.append(
                {
                    "name": name,
                    "primary": name == primary,
                    "instances": option.instance_types,
                    "context_tokens": metadata.get("context_length")
                    or option.environment.get("SM_VLLM_MAX_MODEL_LEN"),
                    "benchmark": benchmark_for_suite(metadata, benchmark_suite),
                    "recipe_metadata": {
                        key: metadata[key]
                        for key in ("instance", "engine", "capabilities", "failed_checks")
                        if key in metadata
                    },
                }
            )
        if order_by == "name":
            rows.sort(key=lambda row: row["name"])
        elif order_by:
            rows.sort(key=lambda row: recipe_sort_key(row, order_by))
    end = offset + limit
    return {"items": rows[offset:end], "total": len(rows), "next_offset": end if end < len(rows) else None}


def aws_instances(
    instance_type: Instance | None = None, instances: PositiveInt = 1, hours: Hours = 1
) -> dict[str, Any]:
    """List SageMaker GPU instances or price a specific SKU for a replica count and duration. Catalog USD prices are estimates, not live capacity or account quotas."""
    catalog = load_catalog()
    matches = [
        {
            "instance_type": item["instanceType"],
            "accelerator": item["acceleratorType"],
            "gpus": item["numGpu"],
            "gib_per_gpu": item["gpuMemGbPerGpu"],
            "startup_timeout_seconds": item.get("startupTimeoutSeconds"),
            **projection(item, instances, hours),
        }
        for item in catalog.instances
        if not instance_type or item["instanceType"] == instance_type
    ]
    if not matches:
        raise ValueError(f"Unknown SageMaker catalog instance: {instance_type}")
    return {
        "pricing_region": catalog.pricing_region,
        "catalog_date": catalog.last_updated,
        "currency": "USD",
        "instances": instances,
        "hours": hours,
        "matches": matches,
    }


def aws_estimate(
    model_id: Model,
    instance_type: Instance | None = None,
    max_model_len: PositiveInt | None = None,
    batch_size: PositiveInt = 1,
    tensor_parallel_size: PositiveInt | None = None,
    safety_margin: Annotated[float, Field(ge=0, lt=1)] | None = None,
    instances: PositiveInt = 1,
    hours: Hours = 1,
) -> dict[str, Any]:
    """Estimate GPU memory fit and projected SageMaker cost for a public model using hf-mem. Matches are ranked by catalog price, not verified benchmarks."""
    return estimate(
        model_id,
        EstimateOptions(max_model_len=max_model_len, batch_size=batch_size),
        instance_type=instance_type,
        tensor_parallel_size=tensor_parallel_size,
        safety_margin=safety_margin,
        count=instances,
        hours=hours,
    )


def aws_plan(
    model_id: Model,
    region: Annotated[str, Field(pattern=r"^[a-z]{2}(-[a-z]+)+-[0-9]+$", max_length=32)],
    recipe: Annotated[str, Field(pattern=r"^[a-zA-Z0-9][a-zA-Z0-9-]{0,62}$")] | None = None,
    instance_type: Instance | None = None,
    instances: PositiveInt = 1,
    tensor_parallel_size: PositiveInt | None = None,
) -> dict[str, Any]:
    """Preview a SageMaker deployment and return a local hf aws deploy command. Use a recipe name from aws_recipes or let hf-aws select defaults. Never creates resources or checks AWS capacity."""
    plan = deployment_plan(
        model_id,
        name=None,
        region=region,
        profile=None,
        role=None,
        instance_type=instance_type,
        count=instances,
        tensor_parallel_size=tensor_parallel_size,
        environment={},
        token=None,
        wait=True,
        recipe_name=recipe,
        use_default_recipe_source=True,
    )
    command = [
        "hf",
        "aws",
        "deploy",
        model_id,
        "--region",
        region,
        "--name",
        plan.name,
        "--instance-type",
        plan.instance_type,
        "--instances",
        str(instances),
    ]
    if plan.recipe_name:
        command.extend(["--recipe", plan.recipe_name])
    if tensor_parallel_size:
        command.extend(["--tensor-parallel-size", str(tensor_parallel_size)])
    return {"plan": plan.public(), "deploy_command": shlex.join(command)}


def create_server(host: str, port: int) -> FastMCP:
    server = FastMCP("hf-aws", host=host, port=port, stateless_http=True, json_response=True)
    annotations = ToolAnnotations(readOnlyHint=True, destructiveHint=False, openWorldHint=True)
    for tool in (aws_recipes, aws_instances, aws_estimate, aws_plan):
        server.tool(annotations=annotations)(async_tool(tool))
    return server


def async_tool(tool):
    @wraps(tool)
    async def call(**kwargs):
        try:
            return await to_thread.run_sync(partial(tool, **kwargs))
        except HfMemError:
            raise ValueError(
                "Cannot estimate this model. Check public weight access and workload settings."
            ) from None
        except (HTTPError, OSError):
            raise ValueError("Cannot access the public Hub model or SageMaker catalog.") from None
        except AwsError as error:
            raise ValueError(str(error)) from None

    return call
