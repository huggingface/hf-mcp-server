# Deprecation backlog

Track compatibility changes here when the replacement lands. At release time, record the first
version that ships both forms and link the migration notice. A review is not a removal deadline.
Remove a public field only in a separately reviewed breaking change after announcing the target
release and checking known callers. Record the removal version here when it ships.

## Open

### `hf_sandbox_status.healthy` → `ready` (PTC)

- **Deprecation:** [#314](https://github.com/huggingface/hf-mcp-server/pull/314), unreleased.
- **Migration:** Read `ready` on both [create and status](ptc.md#sandbox-readiness). For status
  responses from older servers, use `ready ?? healthy`. Both fields now report the same check.
- **Review:** At the next breaking release, check scripts and examples for reads of `healthy`.
  Tool call counts cannot tell us which response fields clients read.
- **Removal:** No release scheduled. Once the migration notice and target release are published,
  remove `healthy` from the status schema and result in `packages/mcp/src/ptc/tools/sandbox.ts`.
  Update the compatibility tests in `sandbox.test.ts` and `ptc/core/wire-schema.test.ts`, keeping
  coverage of `ready` before and after startup.
