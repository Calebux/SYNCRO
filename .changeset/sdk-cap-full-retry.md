---
"@syncro/sdk": minor
---

[v3][sdk] Honour Retry-After from cap-full admission rejections (#1811)

When the gateway rejects a request with `GATEWAY_ADMISSION_CAP_FULL` and a
`Retry-After` header, the SDK now waits for the hinted delay and retries
automatically — using the **same idempotency key** throughout, so no duplicate
channel state is ever signed.

**New exports (`@syncro/sdk/v3`)**

- `GatewayAdmissionCapFullError` — typed error for cap-full admission rejections
  (`code: 'GATEWAY_ADMISSION_CAP_FULL'`, `retryable: true`, `supportsRetryAfter: true`)
- `CapExhaustedError` — raised when the cumulative cap-full wait exceeds the
  configured budget; carries `.waitedMs` and `.cause` (the last gateway error)

**New policy option**

- `DefaultRetryPolicy.maxCapWaitMs` — total milliseconds the SDK may spend
  waiting on cap-full retries (default `30_000`; set to `0` to disable)

**Taxonomy change**

- `GATEWAY_ADMISSION_CAP_FULL` added to `gateway-taxonomy.json`
  (HTTP 503, retryable, supports `Retry-After`)
