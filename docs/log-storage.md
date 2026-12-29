# Hub log storage

Use a **private** bucket for new operational logs. The server does not create
storage, change visibility, copy old files, or grant permissions. Never use a
public bucket. Redaction is not a substitute for access control.

```sh
hf buckets create my-org/mcp-logs --private
hf buckets info my-org/mcp-logs
```

Set `LOGGING_BUCKET_ID=my-org/mcp-logs` and supply `LOGGING_HF_TOKEN` via
your secret store. Use a dedicated writer. If `LOGGING_DATASET_ID` is also
set, **only the bucket is written**. There is no automatic failover to the
dataset on a permission or network error. Remove the bucket setting and
restart to return to the dataset. Keep readers on both sources during a
rollback until all affected UTC partitions have been reconciled.

## File contract and failure handling

Both destinations use `{stream}/YYYY-MM-DD/logs-{UTC timestamp}-{logger UUID}.jsonl`.
The folder is the date of the first upload attempt, not necessarily the event
date. The six streams are `queries`, `sessions`, `gradio`, `logs`, `skills`,
and `events`. Consumers should filter by the event's `time` where relevant.

Each stream has an independent queue. A timeout does not prove that a write
failed on the Hub. The logger retries the _same_ bytes at the _same_ path
and queues newer records separately. A retry across midnight keeps the original
partition. Do not append to or reuse a path for another batch.

- `LOGGING_BATCH_SIZE` triggers uploads by row count, not bytes. A slow upload
  can leave a backlog; the next upload takes up to `max(10000, batch size)`
  queued rows to avoid many sequential requests. Size memory accordingly.
- One pending batch is protected. The waiting queue holds up to
  `max(10000, 2 × batch size)` records. Further arrivals evict the oldest
  waiting records with warnings. The queue is not durable across restarts.
- Monitor upload failures, dropped-record warnings and **event time coverage**
  per stream. A successful upload or a nonempty folder does not imply a full day.
- Shutdown tries to drain within `SHUTDOWN_GRACE_MS`. It cannot guarantee
  delivery of a stalled upload. Keep the normal upload latency well below the
  platform termination deadline.

## Reader-first migration

1. Inventory readers before switching writers. Preserve the original private
   dataset and pin its revision for historical analysis. Do not squash it:
   earlier reports may cite specific commits. Use a read-only bucket mount for
   HF Jobs, e.g. `hf://buckets/my-org/mcp-logs:/logs:ro`.
2. Teach readers to list historical dataset files, active bucket files and
   archived files. Read both destinations on the cutover UTC date. Deduplicate
   identical relative paths across copies. Overlapping historical retries with
   _different_ paths require separate record-level checks.
3. Run a private canary and verify buffered uploads, retry, permissions,
   completeness, and downstream report generation without publishing. Switch
   writers once the readers are ready. Check the first scheduled run after the
   switch and retain a rollback path.
4. An active 42-day window is not enough for a 60-day report. Keep at least 62
   consecutive query upload dates accessible across active and archived storage
   (the report scans an extra day on each side), plus any dates needed for
   catch-up. Allow for late batches. Until archive reads are proven, don't
   expire those partitions. Buckets are mutable: retain a private object manifest
   and verify archived keys, sizes and content hashes before pruning. Use separate
   archive permissions. No automatic archival or expiration is implemented here.
