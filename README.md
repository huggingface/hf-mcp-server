# Hugging Face Official MCP Server 

<img src='https://github.com/evalstate/hf-mcp-server/blob/main/hf-logo.svg' width='100'>

Welcome to the official Hugging Face MCP Server 🤗. Connect your LLM to the Hugging Face Hub and thousands of Gradio AI Applications.

## Installing the MCP Server

Follow the instructions below to get started:

<details>
<summary>Install in <b>Claude Desktop</b> or <b>claude.ai</b></summary>
<br />

Click [here](https://claude.ai/redirect/website.v1.67274164-23df-4883-8166-3c93ced276be/directory/37ed56d5-9d61-4fd4-ad00-b9134c694296) to add the Hugging Face connector to your account. 

Alternatively, navigate to [https://claude.ai/settings/connectors](https://claude.ai/settings/connectors), and add "Hugging Face" from the gallery.

<img src='docs/claude-badge.png' width='50%' align='center' />

</details>

<details>
<summary>Install in <b>Claude Code</b></summary>
<br />

Enter the command below to install in <b>Claude Code</b>:

```bash
claude mcp add hf-mcp-server -t http https://huggingface.co/mcp?login
```

Then start `claude` and follow the instructions to complete authentication.

```bash
claude mcp add hf-mcp-server \
  -t http https://huggingface.co/mcp \
  -H "Authorization: Bearer <YOUR_HF_TOKEN>"
```


</details>

<details>
<summary>Install in <b>Gemini CLI</b></summary>
<br />

Enter the command below to install in <b>Gemini CLI</b>:

```bash
gemini mcp add -t http huggingface https://huggingface.co/mcp?login
```

Then start `gemini` and follow the instructions to complete authentication.

</details>

<details>

<summary>Install in <b>VSCode</b></summary>
<br />

Click <a href="vscode:mcp/install?%7B%22name%22%3A%22huggingface%22%2C%22gallery%22%3Atrue%2C%22url%22%3A%22https%3A%2F%2Fhuggingface.co%2Fmcp%3Flogin%22%7D">here</a> to add the Hugging Face connector directly to VSCode. Alternatively, install from the gallery at [https://code.visualstudio.com/mcp](https://code.visualstudio.com/mcp): 

<img src='docs/vscode-badge.png' width='50%' align='center' />

If you prefer to configure manually or use an auth token, add the snippet below to your `mcp.json` configuration:


```JSON
"huggingface": {
    "url": "https://huggingface.co/mcp",
    "headers": {
        "Authorization": "Bearer <YOUR_HF_TOKEN>"
    }
```

</details>

<details>
<summary>Install in <b>Cursor</b></summary>
<br />

Click <a href="https://cursor.com/en/install-mcp?name=Hugging%20Face&config=eyJ1cmwiOiJodHRwczovL2h1Z2dpbmdmYWNlLmNvL21jcD9sb2dpbiJ9">here</a> to install the Hugging Face MCP Server directly in <b>Cursor</b>. 

If you prefer to use configure manually or specify an Authorization Token, use the snippet below:

```JSON
"huggingface": {
    "url": "https://huggingface.co/mcp",
    "headers": {
        "Authorization": "Bearer <YOUR_HF_TOKEN>"
    }
```
</details>

<details>
<summary>Install in <b>Automatio</b></summary>
<br />

1. In Automatio, open **Integrations > MCP** and click **Add by URL**.
2. Enter `Hugging Face` as the name and `https://huggingface.co/mcp?login` as the URL.
3. Keep **Sign in with the provider (OAuth)**, click **Save and continue** and sign in to Hugging Face.

</details>

Once installed, built-in tools are automatically enabled based on your token's permissions and scopes (anonymous callers receive read-only discovery tools; authenticated tokens receive write, repo creation, and Jobs/Sandbox tools according to their granted scopes). Note that the combined legacy `hf_jobs` tool requires jobs write capability, whereas the PTC profile (`?bouquet=ptc`) exposes read-only job listing/inspection tools (`hf_jobs_list`, `hf_job_get`, `hf_job_logs`) to read-only tokens. Navigate to https://huggingface.co/settings/mcp to manage your MCP setup.

Use `?gradio=none` or the `x-mcp-gradio: none` header to skip saved Gradio Spaces and disable `dynamic_space` invocation. `none` takes precedence over other values.

Other values are ignored, including `all`. If a legacy URL or header names a Space (`owner/name`), the server also skips saved Spaces for that request so an old tool alias cannot point to a different Space. Other tools, including `dynamic_space`, remain available as usual. To connect a Space, remove the legacy option and use [MCP settings](https://huggingface.co/settings/mcp).

> [!TIP]
> Add ?no_image_content=true to the URL to remove ImageContent blocks from Gradio Servers.


![hf_mcp_server_small](https://github.com/user-attachments/assets/d30f9f56-b08c-4dfc-a68f-a164a93db564)


## Quick Guide (Repository Packages)

This repo contains:

 - (`/mcp`) MCP Implementations of Hub API and Search endpoints for integration with MCP Servers. 
 - (`/app`) An MCP Server and Web Application for deploying endpoints.

### MCP Server

The following transports are supported:

- STDIO 
- StreamableHTTP in Stateless JSON Mode (**StreamableHTTPJson**)

The Web Application and HTTP Transports start by default on Port 3000.

The StreamableHTTP service is available at `/mcp`. Although not strictly enforced by the specification, this is a common convention.

The public Streamable HTTP deployment serves its MCP Server Card at `/mcp/server-card`. The public card advertises the canonical `https://huggingface.co/mcp` endpoint without authentication-specific query parameters; loopback deployments and explicit non-Hugging Face hosts in `MCP_ALLOWED_HOSTS` advertise their own `/mcp` endpoint. Card responses support cache revalidation with an `ETag`.

The Web Application at `/metrics` reports server status and MCP method metrics.

The **Skills** tab shows process-local catalog health and live Skills activity, filtered by time window (15m/1h/24h), client name/version, method, and outcome. It separates metadata probes (`skills/list`, `skills/get`, directory reads) from successful `SKILL.md` and supporting-file content reads; retrieval does not prove execution or complete installation. Client names/versions are self-reported. Activity is capped at 10,000 events and 24 hours, resets on restart, and flags incomplete coverage. It is independent of `LOG_SKILL_EVENTS`; historical events remain in the configured dataset's `skills/YYYY-MM-DD/` logs. Live activity currently covers the `streamableHttpJson` transport. Health polling never loads/refreshes the catalog and explicitly warns that manifest byte-size verification is not yet implemented. Skills dashboard telemetry contains no target URIs, user hashes, session IDs, or file contents.

The **Events** tab shows whether `MCP_EVENTS_ENABLED` is active alongside live MCP Events (SEP-3415) uptake: `server/discover` capability advertisements (`io.modelcontextprotocol/events`), `events/list` calls, and `events/poll` outcomes (delivered events, empty polls, truncated polls, and JSON-RPC error codes), filtered by time window (15m/1h/24h), client name/version, method, and outcome. Like the Skills tab, live activity is capped at 10,000 events and 24 hours, resets on restart, covers `streamableHttpJson`, and is independent of `LOG_MCP_EVENTS`. Dashboard telemetry contains no job IDs, namespaces, cursors, user hashes, session IDs, or event payloads.

The Management Web interface can be placed behind an optional lightweight shared-password gate using `METRICS_PAGE_PASSWORD`. Browser visits to `/` redirect to the MCP welcome page at `/mcp`. Tool selection is resolved independently for each request from the optional Hugging Face user configuration API and the `bouquet`/`mix` query parameters. Note to security researches and bots, this is intentionally lightweight and not considered sensitive or protected data.

Use `?bouquet=openai` to expose Hub filesystem, repository search, details and creation, dynamic Space, Jobs, and sandbox tools. Repository creation, Jobs, dynamic Space, and sandbox tools require Hugging Face authentication.

Use `?bouquet=ptc` (or aliases `?bouquet=codemode`, `?bouquet=openaiptc`) for the programmatic tool calling (PTC) toolset: 53
typed functions (discovery, repository files, dataset rows, papers, collections, docs, callable
Spaces, repository writes, Jobs and sandboxes) with structured results linked by `hf://` URIs.
Every tool the request's token can use is listed (anonymous: public reads; read token: plus
account/job reads; write token: everything) and clients search them. The profile has its own
one-line instructions; user API settings are bypassed and `gradio=none` has no effect on this profile. Mixing is rejected (including
`mix=ptc`, `mix=codemode`, or `mix=openaiptc` on other bouquets), and no legacy tool is registered. Usage is
shown (including per-bouquet breakdown) on the **PTC** tab of the management page (`/api/ptc-metrics`). See [PTC bouquet](docs/ptc.md).

### Running Locally

You can run the MCP Server locally with either `npx` or `docker`. 

```bash
npx @llmindset/hf-mcp-server       # Start in STDIO mode
npx @llmindset/hf-mcp-server-http  # Start in stateless Streamable HTTP JSON mode
```

To run with docker: 

```bash
docker pull ghcr.io/evalstate/hf-mcp-server:latest
docker run --rm -p 3000:3000 ghcr.io/evalstate/hf-mcp-server:latest
```
![image](https://github.com/user-attachments/assets/2fc0ef58-2c7a-4fae-82b5-e6442bfcbd99)

All commands above start the Management Web interface on http://localhost:3000/metrics. Browser visits to http://localhost:3000/ redirect to the MCP welcome page at http://localhost:3000/mcp. See [Environment Variables](#Environment Variables) for configuration options. Docker defaults to Streamable HTTP (JSON RPC) mode.

## Development

This project uses `pnpm` for build and development. Corepack is used to ensure everyone uses the same pnpm version (10.12.3).

For OAuth discovery, dynamic registration, or Client ID Metadata Document diagnostics, see
[`docs/oauth-diagnostics.md`](docs/oauth-diagnostics.md) and run `pnpm oauth:diagnose`.

Benchmark harnesses, historical results, and optimization plans are maintained
in the separate [`hf-mcp-tool-optimisations`](docs/benchmarking.md) workspace.

```bash
# Install dependencies
pnpm install

# Build all packages
pnpm build
```

### Build Commands

`pnpm run clean` -> clean build artifacts

`pnpm run build` -> build packages

`pnpm run start` -> start the mcp server application

`pnpm run buildrun` -> clean, build and start

`pnpm run dev` -> concurrently watch `mcp` and start dev server with HMR


## Docker Build

Build the image:
```bash
docker build -t hf-mcp-server .
```

Run with default settings (Streaming HTTP JSON Mode), with the dashboard at `/metrics` on Port 3000.
HTTP clients can send a Hugging Face token in the `Authorization: Bearer` header. It is required when `MCP_STRICT_TOKEN=true`:
```bash
docker run --rm -p 3000:3000 hf-mcp-server
```

Run STDIO MCP Server:
```bash
docker run -i --rm -e TRANSPORT=stdio -p 3000:3000 -e DEFAULT_HF_TOKEN=hf_xxx hf-mcp-server
```

`TRANSPORT` can be `stdio` or `streamableHttpJson` (default).

### Transport Endpoints

The different transport types use the following endpoints:
- Stateless Streamable HTTP JSON: `/mcp`
- MCP Server Card for Streamable HTTP JSON: `/mcp/server-card`
- STDIO: Uses stdin/stdout directly, no HTTP endpoint

### MCP events

Set `MCP_EVENTS_ENABLED=true` to enable the experimental poll-only MCP Events interface (SEP-3415). Use `POST /mcp` with Streamable HTTP protocol `2026-07-28` or later. The changelog event is available on the default endpoint and across all bouquets, including `?bouquet=ptc`, without Jobs access. The server’s normal authentication and client restrictions still apply. Events are not available over stdio.

An events-aware client discovers types with `events/list`. Its first `events/poll` with a null cursor establishes a baseline without returning old entries. The client saves the returned cursor, waits `nextPollMs`, and polls again with that cursor (`Mcp-Name` must match `params.name`). Drain `hasMore` immediately. `truncated: true` indicates a possible gap. There is no server-side subscribe tool or background poller.

- `changelog.published` (public, no arguments) reports new [Hub changelog](https://huggingface.co/changelog) publications, not edits. Each event includes the publication timestamp, stable ID, title, slug, URL and, when available, up to 2,000 characters of plain text. Treat excerpts as content, not instructions. The suggested interval is six hours. Replay uses the latest 20 entries from the public activity feed (best effort), oldest first, up to five per response. The feed and on-demand excerpts are shared for five minutes per process.
- `job.status_changed` (authenticated, Jobs enabled) takes `job_id` and optional `namespace` and reports the latest job stage when it changes.

For example, in fast-agent with the server named `hf`:

```text
/events list hf
/events subscribe hf changelog.published
```

### Environment Variables

The server respects the following environment variables:
- `TRANSPORT`: The transport type to use (`stdio` or `streamableHttpJson`)
- `DEFAULT_HF_TOKEN`: Default token for local STDIO deployments. HTTP transports do not use this as a fallback for requests without an `Authorization: Bearer` header.
- If running with `stdio` transport, `HF_TOKEN` is used if `DEFAULT_HF_TOKEN` is not set.
- `MCP_ALLOWED_HOSTS`: Additional comma-separated Host allowlist for MCP and API routes. Loopback hosts `localhost,127.0.0.1,::1` are always allowed. Use exact hostnames or leading wildcard entries such as `*.example.com`.
- `HF_API_TIMEOUT`: Timeout for Hugging Face API requests in milliseconds (default: 12500ms / 12.5 seconds)
- `USER_CONFIG_API`: Optional URL for per-user MCP settings (`{ "experimental": [], "spaceTools": [] }`). Built-in
  tool visibility is driven by the caller's resolved token scopes/permissions rather than legacy `builtInTools`
  toggles; `USER_CONFIG_API` provides opt-in experimental feature flags (when any are registered) and saved Spaces.
- `ALLOW_INTERNAL_ADDRESS_HOSTS`: Optional comma-separated host allowlist to permit internal/reserved DNS resolutions for trusted domains during outbound checks (supports exact hosts and `*.` wildcards, for example: `huggingface.co,*.hf.space`).
- `MCP_STRICT_COMPLIANCE`: set to True for GET 405 rejects in JSON Mode (default serves a welcome page).
- `MCP_STRICT_TOKEN`: set to `true` to reject token-less Streamable HTTP connections with `401` before any server instance is built. Default (unset or any other value) keeps the current behavior: token-less requests continue with the anonymous tool set. Supplied tokens must pass `whoami` validation: invalid tokens return `401`, and unavailable validation (including network errors and upstream failures) returns `503` without allowing the request to proceed. With strict mode disabled, validation failures other than `401` retain the existing fail-open behavior.
- `MCP_EVENTS_ENABLED`: set to `true` to enable the experimental MCP Events extension ([SEP-3415](https://modelcontextprotocol.io/seps/3415-events-extension)), poll delivery only. Streamable HTTP clients on protocol `2026-07-28` or later can poll [MCP events](#mcp-events). The server keeps no subscription state. Default (unset or any other value) leaves the extension off.
- `DISABLE_TOOLS`: Optional comma-separated tool names to hide from `tools/list` and reject if called, for example `hub_repo_search,hf_fs`. Rejected calls remain visible as errors in the MCP dashboard tool-call statistics.
- `PTC_CURSOR_SECRET`: Optional secret that signs PTC `nextCursor` values (HMAC-SHA256 over the call's arguments, token and position). Set it, with the same value on every replica, to make cursors unforgeable. When unset, a fixed built-in key is used: cursors still work across replicas and restarts and reject accidental edits or reuse with other arguments or another token, but are not protected against deliberate forgery.
- `DEFINITION_TAGS`: Set to `off` to disable definition tags, tag checks, and associated cache hints. Enabled by default for eligible HTTP requests; see [definition tags](packages/app/src/server/definition-tags/README.md).
- `DEFINITION_TAGS_TTL_MS`: Cache-hint TTL for eligible tool-list and discovery results (default: `300000`; `0` allowed). Cache scope is always private.
- `DEFINITION_TAGS_SALT`: Optional deploy-wide tag salt. Changing it invalidates known tags; use the same value across replicas.
- `DEFINITION_TAGS_TEST`: Set to `true` to enable the dashboard Caching tab and runtime salt/statistics controls under `/api/definition-tags`. Leave disabled in production. Controls are per-process and protected only when `METRICS_PAGE_PASSWORD` is configured.
- `PROXY_TOOLS_CSV`: Optional CSV that defines Streamable HTTP proxy tool sources (see below).
- `PROXY_TOKEN`: Optional token used only for startup authentication while discovering `PROXY_TOOLS_CSV` schemas.
- `GRADIO_SKIP_INITIALIZE`: When set to `true`, Gradio MCP calls skip the `initialize` handshake and issue `tools/call` directly.
- `METRICS_PAGE_PASSWORD`: Optional shared password for the Management Web interface at `/metrics` and its `/api/*` endpoints. When unset or empty, the interface remains public. This does not protect `/mcp` or `/mcp/server-card`.
- `HF_SKILLS_DIR`: Local directory containing a prebuilt [SEP-2640](https://github.com/modelcontextprotocol/modelcontextprotocol/pull/2640) skills snapshot: `skills.json` carries each skill's `uri`, complete `frontmatter`, and per-file `{uri,digest}` resource manifest, alongside the expanded skill directories. On HTTP transports, the server verifies every raw SHA-256 digest and checks the actual `SKILL.md` frontmatter before atomically retaining all files in memory. Each skill is limited to 512 files and 16 MiB of raw content, including `SKILL.md` and nested/shared files; a snapshot exceeding either limit is rejected without replacing the last verified snapshot. Directory reads include empty directories. Snapshots have a three-hour freshness TTL; stale requests keep using the last valid snapshot while one background refresh is loaded and verified, and refresh failures retain that verified snapshot with a five-minute retry delay. The HTTP server implements `skills/list`, `skills/get`, `resources/read`, and optional `resources/directory/read`, and advertises `io.modelcontextprotocol/skills` with `directoryRead: true` only when a valid snapshot is available. Skills are not exposed over the long-lived STDIO transport. Defaults to `/mnt/hf-skills/distribution/latest`, intended for a Hugging Face Space volume mounted from `hf://buckets/huggingface/skills`.
- `LOGGING_BUCKET_ID`: Optional private Hub bucket `owner/name` for operational logs. Takes precedence over `LOGGING_DATASET_ID`; the server writes to one destination only. Create the bucket first and restrict access: these logs can contain sensitive data. See [log storage and cutover](docs/log-storage.md).
- `LOGGING_DATASET_ID`: Optional legacy Hub dataset `owner/name` for logs when no bucket is configured. If neither destination is configured, remote logging is off.
- `LOGGING_HF_TOKEN`: Write token for the logging destination (falls back to `DEFAULT_HF_TOKEN`). Prefer a dedicated, narrowly scoped secret.
- `LOGGING_BATCH_SIZE`: Record count that triggers a flush (default: `100`). Backlogged rows are coalesced on the next upload (up to the larger of this threshold or 10,000 rows). `LOGGING_FLUSH_INTERVAL` sets the flush interval in milliseconds (default: `300000`, also the minimum in production outside analytics mode).
- `LOGGING_UPLOAD_TIMEOUT_MS`: Per-attempt deadline in milliseconds (default: `30000`). Failed batches retry with the same object key and bytes, backing off from 1 to 60 seconds. This does not extend the shutdown grace period.
- `LOG_QUERY_EVENTS`: Enable tool queries in `queries/` (default: `true`). `LOG_SYSTEM_EVENTS` controls `sessions/` and `gradio/` (default: `true`).
- `LOG_SKILL_EVENTS`: Enables historical product-usage logging for SEP-2640 Skills probes when a log destination and token are configured (default: `true`). Events are written under `skills/YYYY-MM-DD/`, separately from tool queries, and contain client/protocol correlation, success, duration, cursor presence, aggregate result counts, and the requested `skill://` URI for targeted get/read operations. Cursor values, frontmatter, resource content, response bodies, and error messages are not recorded.
- `LOG_MCP_EVENTS`: Enables historical product-usage logging for SEP-3415 MCP Events (`events/list` and `events/poll`) when a log destination and token are configured (default: `true`). Events are written under `events/YYYY-MM-DD/`, separately from tool queries, and contain client/protocol correlation, normalized event name (`changelog.published`, `job.status_changed`, or `[unknown]`), outcome classification (`ok`, `delivered`, `empty`, `truncated`, or error category), JSON-RPC error code, duration, cursor/`maxAgeMs` presence, and delivered event count. Job IDs, namespaces, cursor values, event payloads, and error messages are not recorded.
- `SHUTDOWN_GRACE_MS`: Upper bound for a graceful shutdown on `SIGTERM`/`SIGINT` (default: `25000`). The server drains in-flight HTTP requests for at most `min(5s, grace/3)`, then flushes buffered remote logs, then exits. Keep it below the platform's stop timeout.
- `MCP_WORKERS`: Number of Node `cluster` HTTP worker processes in production `streamableHttpJson` mode. Unset or `0` (default) runs single-process with zero IPC; `auto` uses `max(1, min(availableParallelism - 1, 7))`; or set an integer `1..64`. Ignored in `NODE_ENV=development` (Vite HMR requires single-process). Cluster mode uses a standalone in-process supervisor IPC hub to centralize live dashboard metrics, legacy `Mcp-Session-Id` state, and Hub log batching within a single container without requiring Redis or an external log collector.
- `MCP_WORKER_HEADER`: Set to `true` to emit an `X-MCP-Worker` response header (`<workerId>` in cluster mode or `single` in single-process mode) for diagnostics.
- `CLUSTER_RESPAWN_DELAY_MS`: Delay in milliseconds before the cluster supervisor respawns a crashed worker (default: `1000`). Deployment tuning / local testing override.
- `CLUSTER_IPC_MAX_PENDING_BYTES` / `CLUSTER_IPC_MAX_BATCH_BYTES`: Byte caps for a cluster worker's queued IPC backlog (default: `16777216`, 16 MiB) and single outgoing IPC batch (default: `262144`, 256 KiB). Internal tuning / testing overrides.
- `MCP_SERVER_SESSION_ID`: Internal server session identifier included in dataset log streams (default: auto-generated UUID per server startup, inherited by all cluster workers from the supervisor). Override only when correlating logs externally or in tests.
- `HF_WHOAMI_URL`: Endpoint override for Hugging Face token validation (default: `https://huggingface.co/api/whoami-v2`). Enforces the Hugging Face Hub HTTPS allowlist (`huggingface.co` / `hf.co`); loopback HTTP (`http://127.0.0.1` / `localhost`) is permitted in `development`/`test` or when `ALLOW_LOOPBACK_HUB_URL=true`.
- `LOGGING_HUB_URL`: Hugging Face Hub API base URL override used by the dataset log uploader (default: standard Hugging Face Hub API URL). Enforces the same Hugging Face Hub HTTPS allowlist and `ALLOW_LOOPBACK_HUB_URL=true` loopback gate as `HF_WHOAMI_URL`.
- `SESSION_IDLE_TTL_HOURS`: Idle expiration TTL in hours for in-memory legacy analytics sessions (default: `24`; `0` disables expiration).
- `SESSION_MAX`: Maximum number of in-memory legacy analytics sessions retained before LRU eviction (default: `1000000`; `0` disables the cap).
- `RUNTIME_METRICS_LOG_INTERVAL_MS`: Interval for writing a `runtime_sample` record (event-loop utilisation, CPU, event-loop delay, memory, connection reuse, `X-Forwarded-For` hop counts) to the System dataset stream (default: `60000`; `0` disables). Requires system event logging to be enabled. The same data is shown live in the dashboard's Process runtime card.

#### Optional Management Interface Password

Set `METRICS_PAGE_PASSWORD` to a non-empty value to enable a lightweight shared-password gate for the Management Web interface and its API endpoints:

- Browser visits to `/` redirect to `/mcp`. Visits to `/metrics` are redirected to `/metrics/login` until the password is accepted.
- A successful login redirects back to `/metrics`.
- A successful login stores a signed, 30-day `HttpOnly`, `SameSite=Lax` cookie. HTTPS requests also receive the `Secure` cookie attribute.
- `/api/transport`, `/api/sessions`, `/api/transport-metrics`, and `/api/skills-metrics` require the cookie or a valid scraper credential.
- `/mcp` and the public `/mcp/server-card` are not affected.

This is intended only to discourage casual browsing. It has no users, roles, rate limiting, or audit trail and is **not a substitute for real authentication, HTTPS, or access control at the platform/reverse-proxy layer**.
When HTTPS terminates at a reverse proxy, the proxy must overwrite `X-Forwarded-Proto` with the actual client protocol so the application can apply the cookie's `Secure` attribute correctly.

For a Hugging Face Space, configure this as a **Space secret** in the Space settings. A GitHub Actions secret is not automatically passed to a running Space by this repository's workflows. With the Hugging Face CLI, the equivalent command is:

```bash
hf spaces secrets add <org>/<space> -s METRICS_PAGE_PASSWORD='<shared-password>'
```

Automated scrapers can send the password in a header:

```bash
curl --fail-with-body --silent --show-error \
  -H "X-Metrics-Password: ${METRICS_PAGE_PASSWORD}" \
  https://your-space.hf.space/api/transport-metrics
```

For simple URL-based jobs, a URL-encoded query parameter is also accepted:

```bash
curl --fail-with-body --silent --show-error --get \
  --data-urlencode "metrics_password=${METRICS_PAGE_PASSWORD}" \
  https://your-space.hf.space/api/transport-metrics
```

Prefer the header where possible. Query-string passwords can be retained in reverse-proxy or access logs, monitoring systems, shell process listings, and browser history even though the application does not log the credential itself.

To expose the shared Hugging Face skills catalog from a Space, mount the bucket and keep `HF_SKILLS_DIR` pointed at its latest distribution directory:

```bash
hf spaces volumes set <org>/<space> -v hf://buckets/huggingface/skills:/mnt/hf-skills:ro
hf spaces variables add <org>/<space> -e HF_SKILLS_DIR=/mnt/hf-skills/distribution/latest
```

### Monitoring HTTP rate limits

The HTTP dashboard and `GET /api/transport-metrics` (`rateLimits`) separate completed `/mcp` responses from outbound HTTP attempts. Each row has `responses`, `http429`, `http503` and `last429At` (UTC or `null`). No request URLs, headers or identities are exported by these counters.

- `mcp`: responses finished by this server, not rejections at a CDN or proxy. Compare with ingress metrics.
- `whoami`, `hubApi`, `datasetViewer`, `other`: Node fetch/Undici responses in the HTTP process, grouped by whoami, remaining Hub API, Dataset Viewer and everything else. These include retries, redirects and background calls. A tool error can still return HTTP 200; throttled auth validation can return 503 in strict mode.
- `logHubApi`, `logOther`: Hub API and other HTTP responses in the log upload threads, **not** batches or log rows. One upload can involve multiple requests. Non-Undici traffic and failures before response headers are not counted.

Before changing log storage, scrape the existing metrics endpoint every minute and retain only `startupTime` and `rateLimits`. Compare five-minute deltas for `http429 / responses` by source, and `logHubApi.responses` per 1,000 MCP responses at similar traffic levels before and after cutover. Skip zero denominators and intervals crossing restarts. In cluster mode use the supervisor totals and check `runtimeMetrics.cluster.ipcDropped`. A simultaneous spike suggests a shared limit but does not establish that callers and logging share a quota.

[Example dashboard with synthetic counters](docs/http-rate-limits.png)

### Proxy tools (Streamable HTTP via CSV)

You can load proxy tool definitions at startup by setting `PROXY_TOOLS_CSV` to a **HTTPS URL** or a **local file path**.
If those proxy servers require authentication, set `PROXY_TOKEN`. User, default, and logging tokens are never used
for startup proxy schema discovery.
The server fetches each MCP endpoint once on startup, runs `initialize` + `tools/list` (10s timeout), and registers any tools returned.
If a source fails or returns no tools, it is skipped (no startup failure).

**CSV format**

```
proxy_id,url,response_type,allow_anonymous,forward_hf_token
papers,https://evalstate-hf-papers.hf.space/mcp,SSE,false,true
news,https://example.com/mcp,JSON,false,true
hfnlweb,https://rvguha-hfnlwebdemo.hf.space/mcp/,SSE,true,false
```

- `proxy_id` (also accepted as `tool_name` in the header): local tool name for single-tool upstreams; identifier for
  the proxy source when the upstream exposes multiple tools.
- `url`: Streamable HTTP MCP endpoint.
- `response_type`: legacy compatibility field; `SSE` and `JSON` are both accepted. Proxy calls can still consume
  upstream Streamable HTTP responses, while this server always returns direct JSON-RPC responses to its clients.
- `allow_anonymous`: optional boolean, default `false`. Allows unauthenticated clients to discover **and call** this
  source's tools when selected. It does not automatically add the tools to the default discovery selection.
- `forward_hf_token`: optional boolean, default `true` for compatibility. Set to `false` to omit the caller's HF
  credential from both `Authorization` and `X-HF-Authorization` on upstream tool calls and MCP App resource reads.
  The client may still authenticate to this MCP server; disabling forwarding does not change that authentication.

Columns are positional in the order shown. Existing three-column rows remain supported. Missing or blank policy fields
use the defaults above; nonempty values must be `true` or `false` (case-insensitive). Invalid policy values cause the
whole row to be skipped, rather than silently enabling forwarding. Both policies apply to every tool from that source.

`PROXY_TOKEN` is a separate, explicitly configured startup discovery credential and is **not** controlled by
`forward_hf_token`. If set, it is sent to downstream sources during startup schema discovery, including public sources.
Leave it unset when no startup credential should be sent. Caller credentials and `HF_TOKEN` / `DEFAULT_HF_TOKEN` are
never used as startup discovery fallbacks.

For the public HFNLWebDemo endpoint, use `true,false` as shown above. The trailing slash in `/mcp/` is required.
CSV changes take effect after restarting the server. Deploy a version supporting these policy columns **before**
relying on them: older versions ignore the extra columns and retain authenticated-only access with token forwarding.

**Tool naming**

Tool naming depends on how many tools the upstream MCP endpoint returns:

- Single upstream tool: the exposed tool name is the first CSV column.
- Multiple upstream tools: the exposed tool names are the upstream tool names.

If an exposed proxy tool name collides with an already-registered tool, the proxy tool is skipped and a warning is
logged.

Proxy tools loaded from `PROXY_TOOLS_CSV` are included by default in `tools/list` (gated by verified authentication
unless `allow_anonymous` is `true`, and subject to `DISABLE_TOOLS`). You can also use `bouquet=proxy` or `mix=proxy`
when narrowing with bouquets. Direct calls to a known startup-configured proxy tool enforce the same verified-auth,
`allow_anonymous`, and `DISABLE_TOOLS` rules.

**Experimental flags via `USER_CONFIG_API`**

When experimental feature flags are registered in `EXPERIMENTAL_TOOL_IDS`, an upstream `USER_CONFIG_API` response can
opt a user into recognized flags via:

```json
{
  "experimental": []
}
```

Source URLs, `allow_anonymous`, and `forward_hf_token` remain trusted server-catalog settings, not user settings.

### Dynamic Space health checks

`monitor/distribution/bin/monitor.py --check` is a read-only CSV health check for the catalog configured by
`DYNAMIC_SPACE_DATA`. It checks Hub runtime state and each runnable Space's Gradio MCP schema, but never invokes a
tool, restarts a Space, or opens a PR. Run it locally with:

```bash
pnpm health:dynamic-spaces
```

It uses Python 3 and the standard library. The catalog URL must be public. It uses `HF_TOKEN`, then
`DEFAULT_HF_TOKEN`, for private Space metadata and schema requests. Sleeping Spaces are accepted from Hub metadata
without waking them unless `HEALTH_PROBE_SLEEPING=true`.

For the eight-hour repair schedule and read-only dashboard, follow [`monitor/README.md`](monitor/README.md).
The Bucket preserves reports and the atomic ledger.
`HF_TOKEN` (falling back to `DEFAULT_HF_TOKEN`) is the parent Hub credential for health reads, restarts, and
PR creation; both repair actions are enabled when it is present. `RESPONSES_API_KEY` (or its `OPENAI_API_KEY`
fallback) is the Doctor model credential. `MONITOR_HF_TOKEN`, if set, is a separate read-only token passed only to
the Doctor. Omit `HF_TOKEN` for a public read-only monitor. Job logs contain one status line per Space and a final
summary.

Exit code `0` means every Space is healthy and `1` means at least one Space is unhealthy or degraded. Invalid catalog
or configuration is reported as exit code `2`. Optional tuning variables are `HEALTH_TIMEOUT_SECONDS`,
`HEALTH_ATTEMPTS`, `HEALTH_RETRY_DELAY_SECONDS`, and `HEALTH_PROBE_SLEEPING`. See
[`monitor/README.md`](monitor/README.md) for retry and manual-reset policy.
