---
"@syncro/metering": patch
---

Add `instanceId` field to `DegradedUsageRecord` (Issue #1964). Every degraded
usage record now carries a stable per-process identifier so reconciliation can
confirm it has seen records from every live gateway instance during an outage.
The field is optional — existing callers that do not set it are unaffected.
