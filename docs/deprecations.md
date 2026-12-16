# Deprecation backlog

Track compatibility changes here when the replacement lands. At release time, record the first
version that ships both forms and link the migration notice. A review is not a removal deadline.
Remove a public field only in a separately reviewed breaking change after announcing the target
release and checking known callers. Record the removal version here when it ships.

## Open

### `hf_sandbox_create.ready` and `hf_sandbox_status.healthy` → `state` (PTC)

- **Deprecation:** [#314](https://github.com/huggingface/hf-mcp-server/pull/314), unreleased.
- **Migration:** Check [state on both tools](ptc.md#sandbox-readiness). Poll only while
  `STARTING`; use the sandbox only when `READY`. Both legacy booleans mean `state == "READY"`.
  A false value cannot distinguish startup from a terminal state.
- **Review:** At the next breaking release, check scripts and examples for reads of `ready`
  and `healthy`. Tool call counts cannot tell us which response fields clients read.
- **Removal:** No release scheduled. Once the migration notice and target release are published,
  remove both booleans from the schemas and results in `packages/mcp/src/ptc/tools/sandbox.ts`.
  Update `sandbox.test.ts` and `ptc/core/wire-schema.test.ts`, keeping coverage of all four states.
