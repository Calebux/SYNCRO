---
"@syncro/backend": minor
---

Replace per-instance file log with Postgres-backed degraded usage log in
production (Issue #1964).

**Problem:** `FileDegradedUsageLog` wrote to `data/metering/degraded-usage.jsonl`
under `process.cwd()`. On a container platform each instance wrote its own file,
the file was lost on redeploy, and reconciliation only ever saw one instance's
records.

**Solution:**

- New `PostgresDegradedUsageLog` writes every degraded usage record to the
  existing `degraded_usage_log` Postgres table (Issue #1445). The table is
  shared across all instances and survives redeployment, so reconciliation sees
  the complete cross-instance record set.

- Each record is tagged with `instance_id` (from `INSTANCE_ID` /
  `FLY_MACHINE_ID` / `K8S_POD_NAME` / `hostname`, in that order) via a new
  migration (`20261124000000_degraded_usage_log_instance_id.sql`).

- **Production boot fails fast** when `METER_DEGRADED_LOG_BACKEND=file` is
  set without `METER_DEGRADED_LOG_PATH` pointing at a non-default absolute path
  (i.e. a mounted persistent volume). The default under `process.cwd()` is
  explicitly rejected.

**Configuration:**

```
METER_DEGRADED_LOG_BACKEND=postgres   # default — shared Postgres table
METER_DEGRADED_LOG_BACKEND=file       # single-instance only; needs:
METER_DEGRADED_LOG_PATH=/mnt/data/metering/degraded-usage.jsonl
INSTANCE_ID=my-pod-7                  # optional; falls back to hostname
```

**`append` durability:** fire-and-forget async write; a failed write is logged
(with the full record for manual replay) but never throws, matching the
synchronous `appendFileSync` contract of the file log.

**`read()` / `readAsync()`:** `read()` returns the in-memory cache (synchronous
contract); `readAsync()` queries the table fresh and updates the cache.
Reconciliation should call `readAsync()` for a guaranteed cross-instance view.
