import asyncio
import json
import shlex
from types import SimpleNamespace

import pytest
from hf_aws import planning, recipes
from hf_aws.hf_mem import GpuFit, HfMemEstimate
from mcp.server.fastmcp.exceptions import ToolError
from tools import create_server


@pytest.fixture
def call():
    server = create_server("127.0.0.1", 8000)

    def invoke(tool, **params):
        _, result = asyncio.run(server.call_tool(tool, params))
        return result

    return invoke


@pytest.fixture
def catalog(tmp_path, monkeypatch):
    index = tmp_path / "recipes.jsonl"
    rows = []
    for name, price, throughput in [("primary", 4, 10), ("cheap", 1, None), ("fast", 2, 50)]:
        rows.append(
            json.dumps(
                {
                    "model_id": "org/model",
                    "recipe": name,
                    "primary": name == "primary",
                    "instance_types": ["ml.g5.xlarge"],
                    "instance": {"price_per_hour_usd": price},
                    "image": "example.org/vllm:1",
                    "environment": {"SM_VLLM_MODEL": "org/model", "API_KEY": "hidden"},
                    "metrics": [{"suite": "single-request", "output_throughput": throughput}],
                }
            )
        )
    index.write_text("\n".join(rows))
    monkeypatch.setattr(recipes, "hf_hub_download", lambda *a, **kw: index)
    monkeypatch.setattr(planning.HfApi, "model_info", lambda *a, **kw: SimpleNamespace(gated=True, private=False))


def test_recipe_comparison_and_pagination(call, catalog):
    assert call("aws_recipes")["items"] == [{"model_id": "org/model", "recipe_count": 3}]
    query = {"model_id": "org/model", "order_by": "throughput", "benchmark_suite": "single-request", "limit": 2}
    page = call("aws_recipes", **query)
    assert [r["name"] for r in page["items"]] == ["fast", "primary"]
    assert page["items"][1]["primary"]
    last = call("aws_recipes", **query, offset=page["next_offset"])
    assert [r["name"] for r in last["items"]] == ["cheap"]
    assert last["next_offset"] is None
    assert call("aws_recipes", model_id="org/model", order_by="hourly-cost")["items"][0]["name"] == "cheap"


def test_preview_is_redacted_and_command_preserves_recipe(call, catalog):
    result = call("aws_plan", model_id="org/model", region="us-west-2", recipe="cheap", instances=2)
    plan = result["plan"]
    assert plan["use_hf_token"] and "hidden" not in json.dumps(result)
    args = shlex.split(result["deploy_command"])
    assert args[:4] == ["hf", "aws", "deploy", "org/model"]
    assert args[args.index("--recipe") + 1] == "cheap"
    assert args[args.index("--instances") + 1] == "2"
    assert args[args.index("--instance-type") + 1] == "ml.g5.xlarge"
    with pytest.raises(ToolError, match="Unknown recipe"):
        call("aws_plan", model_id="org/model", region="us-west-2", recipe="missing")


def test_projected_cost_and_memory_fit(call, monkeypatch):
    def fit(model, layouts, *, options, **kwargs):
        return [HfMemEstimate(GpuFit(options.max_model_len <= 4096, 1024, 1, 24 * 1024**3, 1, 4096), ())]

    monkeypatch.setattr(planning, "run_hf_mem_batch", fit)
    params = {"instance_type": "ml.g5.2xlarge", "instances": 2, "hours": 3}
    sku = call("aws_instances", **params)["matches"][0]
    assert sku["estimated_cost"] == pytest.approx(sku["price_per_hour"] * 6)
    result = call("aws_estimate", model_id="org/model", max_model_len=4096, **params)
    assert result["matches"][0]["estimated_cost"] == sku["estimated_cost"]
    assert not result["runtime_verified"]
    assert call("aws_estimate", model_id="org/model", max_model_len=8192, **params)["matches"] == []


@pytest.mark.parametrize("model", ["../model", "https://example.org/model", "org/model"])
def test_rejects_urls_and_local_models(call, tmp_path, monkeypatch, model):
    monkeypatch.chdir(tmp_path)
    (tmp_path / "org/model").mkdir(parents=True)
    with pytest.raises(ToolError, match="model_id"):
        call("aws_estimate", model_id=model)
    with pytest.raises(ToolError, match="model_id"):
        call("aws_plan", model_id=model, region="us-west-2")
