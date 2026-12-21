# @syncro/sdk

Official TypeScript/JavaScript SDK for the **SYNCRO** Payments Platform.

x402-compatible payment handling, Soroban contract interactions, webhook verification, and channel management. Developers should use these SDK methods instead of calling raw API endpoints or Soroban contracts directly.

> **⚠️ Deprecation notice — previous major (v1.x)**
>
> `@syncro/sdk` v1.x carried a subscription management SDK. The final v1.x release is **1.1.0**. No further v1.x patches are planned. The subscription API has been **removed** in v3.0.0 — there is no upgrade path, shim, or adapter. Existing subscription integrations must be rewritten against the v3 payments surface.

---

## Versioning and Deprecation Policy

`@syncro/sdk` follows [Semantic Versioning 2.0.0](https://semsemver.org/).

### What constitutes a breaking change (major bump)

- Removing or renaming an export listed in `sdk/api-surface.md`
- Changing a stable error `code` string or `retryable` flag
- Making a previously optional field required
- Narrowing an accepted type or widening a returned type in a way that breaks existing consumers

### What is a non-breaking addition (minor bump)

- New exported symbol
- New optional field on an existing interface
- New error subclass
- New method on a client class

### Deprecation window

1. A symbol is marked `@deprecated` in JSDoc for at least **one minor release** before removal.
2. The `[Unreleased]` section of `CHANGELOG.md` must document the deprecation.
3. Removal ships in the next **major** version.

### Experimental APIs

Unstable/preview exports live under the `./experimental` sub-path and may change in any release:

```typescript
import { something } from "@syncro/sdk/experimental";
```

### API Surface report

`sdk/api-surface.md` is committed to the repo and lists every public symbol.
CI (`npm run check:api-surface -w sdk`) fails when a new export is added
without updating the report — making surface changes visible in review.

---

## Installation

```bash
npm install @syncro/sdk
```

## Quick Start — v3 Payments

```typescript
import { createPaidFetch } from "@syncro/sdk/v3";

const fetch = createPaidFetch({
  spendingKey: "...",
  gatewayPublicKey: "<trusted Ed25519 PEM from the gateway's well-known receipt-key endpoint>",
});
const res = await fetch("https://api.syncro.example.com/charge");

if (res.receipt) {
  console.log("Payment settled:", res.receipt.transaction);
}
```

`createPaidFetch` only signs a `PAYMENT-REQUIRED` challenge after verifying its
Ed25519 signature with `gatewayPublicKey`. Obtain and pin that key from the
gateway's `/.well-known/syncro-receipt-keys` endpoint over a trusted channel.
The gateway deployment must keep its receipt signing key pair persistent so
the published public key remains stable across restarts.
Unsigned challenges, invalid signatures, and responses without a configured
gateway key are returned as 402 responses without signing or retrying.

## Configuration

```typescript
import { Money, pricing, metered, hostedGateway } from "@syncro/sdk";

// Route pricing — amounts are decimal strings, never floating-point numbers
const route = pricing({
  defaultPrice: Money.parse("0.01", "USDC", 7),
  currency: "USDC",
  "GET /api/charge": Money.parse("0.05", "USDC", 7),
  "POST /api/charge": Money.parse("0.10", "USDC", 7),
});

// Metered pricing — charge by unit quantity
const meteredRoute = metered({
  unit: "request",
  pricePerUnit: 0.001,
});

// Hosted gateway — delegate payment to a gateway
const gateway = hostedGateway({
  gatewayUrl: "https://gateway.syncro.example.com",
  apiKey: "gw_key_...",
});
```

### Metering failure behaviour

When SYNCRO cannot be reached to meter a request, the provider middleware
**rejects by default** with a `503` response that includes a `Retry-After`
hint. This prevents accidentally serving your API for free during an outage.

If you would rather keep serving traffic when metering fails, you must opt in
explicitly:

```typescript
import { metered } from "@syncro/sdk";

const meteredRoute = metered({
  unit: "request",
  pricePerUnit: 0.001,
  // ⚠️ Explicit opt-in: serve requests for free when metering fails.
  // A warning is logged once per process, and each served-free request is
  // counted so you can observe the cost.
  onFailure: "serve-free",
});
```

> **Breaking change (v3):** the default `failureMode` changed from `'serve-free'`
to `'reject'`. Providers relying on the old default must set
`onFailure: "serve-free"` explicitly.

## Receipt Verification

### Programmatic Verification

```typescript
import { verifyReceipt, decodeReceiptHeader } from "@syncro/sdk";

const receipt = decodeReceiptHeader(headers["x-syncro-receipt"]);
const ok = verifyReceipt(receipt);
if (!ok) throw new Error("Invalid receipt");
```

### CLI Verification

The SDK includes a command-line tool to verify receipts from files or URLs:

```bash
# Verify a receipt from a file
syncro-receipt-verify \
  --file receipt.json \
  --public-key provider-key.pem \
  --channel ch_abc123 \
  --nonce n_xyz789

# Verify a receipt from a URL
syncro-receipt-verify \
  --url https://api.syncro.example.com/api/v3/receipts/rcpt_123 \
  --public-key provider-key.pem \
  --channel ch_abc123 \
  --nonce n_xyz789

# Get machine-readable JSON output
syncro-receipt-verify \
  --file receipt.json \
  --public-key provider-key.pem \
  --channel ch_abc123 \
  --nonce n_xyz789 \
  --json
```

**Exit codes:**
- `0`: Receipt is valid (all checks passed)
- `1`: Receipt is invalid or an error occurred

**Output format:**

By default, the command prints a human-readable summary showing pass/fail for each verification check:

```
Receipt Verification Result:
══════════════════════════════════════════════════
✓ PASS Receipt Shape
✓ PASS Signature
✓ PASS Amount
✓ PASS Channel
✓ PASS Nonce
══════════════════════════════════════════════════
Overall: ✓ VALID

Derived Amount: 1000 (minor units)
```

With `--json`, the output is machine-readable JSON matching the `VerifyReceiptResult` type.

## Webhook Verification

```typescript
import {
  verifyWebhookSignature,
  parseWebhookHeaders,
  createWebhookHandler,
  SYNCRO_WEBHOOK_HEADERS,
} from "@syncro/sdk";

// Express-style example
app.post("/webhooks/syncro", express.raw({ type: "application/json" }), async (req, res) => {
  const rawBody = req.body.toString("utf8");
  const headers = parseWebhookHeaders(req.headers);
  const secret = process.env.SYNCRO_WEBHOOK_SECRET!;

  if (!headers.signature || !verifyWebhookSignature(rawBody, headers.signature, secret)) {
    return res.status(401).send("Invalid signature");
  }

  const event = JSON.parse(rawBody);
  // Handle event ...

  res.status(200).send("OK");
});

// Or use the bundled handler factory
const handleSyncroWebhook = createWebhookHandler(process.env.SYNCRO_WEBHOOK_SECRET!, {
  "subscription.renewed": async (event) => {
    console.log("Renewed:", event.data.subscription_name);
  },
});
```

### Delivery headers

| Header | Constant | Purpose |
|--------|----------|---------|
| `X-Syncro-Signature` | `SYNCRO_WEBHOOK_HEADERS.signature` | HMAC-SHA256 hex digest of the raw JSON body |
| `X-Syncro-Delivery-Id` | `SYNCRO_WEBHOOK_HEADERS.deliveryId` | Unique delivery identifier |
| `X-Syncro-Retry-Count` | `SYNCRO_WEBHOOK_HEADERS.retryCount` | Retry attempt number for redeliveries |
| `X-Syncro-Replay-Id` | `SYNCRO_WEBHOOK_HEADERS.replayId` | Identifier when replaying from dead-letter queue |

Always verify signatures against the **raw request body** string. Re-serializing parsed JSON can invalidate the signature.

## Stellar Transaction Memos

SYNCRO uses a compact, standardized memo format for Stellar transactions to support cross-platform receipt verification.

**Format:** `S1:<type>:<subscriptionIdHash>`

`subscriptionIdHash` is the first 12 hex characters of `SHA-256(subscriptionId)`.

```typescript
import {
  buildSyncroMemo,
  parseSyncroMemo,
  validateSyncroMemo,
  verifyTransactionMemo,
} from "@syncro/sdk/stellar";

const memo = buildSyncroMemo("create", subscriptionId);
// => "S1:c:a1b2c3d4e5f6"

const parsed = parseSyncroMemo(memo);
const isValid = validateSyncroMemo(memo, "create", subscriptionId);

const receiptOk = verifyTransactionMemo(
  { memo, successful: true, hash: txHash },
  "create",
  subscriptionId,
);
```

Legacy memos that do not match the `S1:` format are treated as backward-compatible/unparsed.

## Error Handling

The SDK throws typed errors so you can handle them precisely:

```typescript
import {
  SyncroError,
  NotFoundError,
  AuthError,
  RateLimitError,
  ValidationError,
} from "@syncro/sdk";

try {
  await sdk.getSubscription("bad-id");
} catch (err) {
  if (err instanceof NotFoundError) {
    console.error("Not found:", err.message); // err.code === "NOT_FOUND"
  } else if (err instanceof AuthError) {
    console.error("Check your API key");
  } else if (err instanceof RateLimitError) {
    console.error(`Rate limited. Retry after ${err.retryAfter}s`);
  } else if (err instanceof SyncroError) {
    console.error(`SDK error [${err.code}]:`, err.message);
  }
}
```

## Using Types Only (`@syncro/sdk/types`)

You can import types without the runtime SDK:

```typescript
import type {
  RetryOptions,
  StellarWallet,
  StellarKeypair,
  PaidReceipt,
  PaidReceiptPayload,
} from "@syncro/sdk/types";
```

## Sub-path Exports

| Sub-path | Description |
|----------|-------------|
| `@syncro/sdk` | Main entry — payments utilities, webhooks, receipts, Stellar memos, contract bindings, pricing, channels |
| `@syncro/sdk/v3` | v3 payments API — `GatewayCl

/* … truncated 564 chars — edit only what you need near the top … */
