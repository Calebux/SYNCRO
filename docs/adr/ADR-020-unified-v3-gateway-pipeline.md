# ADR-020: Unified v3 Paid-Call Gateway Pipeline and Removal of `apps/gateway`

- **Status**: Accepted
- **Date**: 2026-12-21
- **Issues**: #1982, #1983, #1984, #1985

## Context

The repository had drifted into three separate gateway implementations:

1. **`POST /api/v3/gateway/paid`** (`backend/src/routes/v3-gateway.ts` → `V3GatewayService.processPaidCall`):
   used the provider store, rate cards, `InMemoryMeter`, `DegradedAdmissionController`, `RateLimiter`,
   and header-only `x-syncro-agent-id`, never issued HTTP `402` / `PAYMENT-REQUIRED`, never verified
   `PAYMENT-SIGNATURE`, and returned only `X-SYNCRO-RECEIPT` / `X-SYNCRO-RECEIPT-URL`.
2. **`POST /api/v3/gateway/{proxy,inference,storage,compute}`** (`backend/src/routes/v3/gateway.ts` →
   `createGatewayLifecycle()` middleware stack in `backend/src/services/v3/gateway-lifecycle.ts`):
   used `meteredRouteRegistry`, `spendCapService`, `meterUsageLedgerService`, and issued/verified
   `PAYMENT-REQUIRED` / `PAYMENT-SIGNATURE` / `PAYMENT-RESPONSE`.
3. **`apps/gateway`**: an orphaned standalone Express skeleton missing `package.json`, `tsconfig.json`,
   `../billing/reservations.js`, and `../logger.js`, and calling `callUpstream` with the wrong
   signature. No workspace, script, CI workflow, or document built or referenced it.

Because the backend served paid calls through two unrelated pipelines:
- Fixes and security hardening landed in one path and missed the other.
- Agents built on `@syncro/sdk`'s `createPaidFetch` could not complete a paid call against
  `/api/v3/gateway/paid`.
- Challenge pricing in `GET /api/v3/gateway/challenge` and `gateway-lifecycle.ts` rounded amounts
  to cents (`Math.round(... * 100) / 100`), causing micro-priced routes to advertise `0`.

## Decision

1. **Consolidate on `createGatewayLifecycle()` as the single paid-call pipeline.**
   - `backend/src/services/v3/gateway-lifecycle.ts` now serves both the built-in metered routes
     (`/api/v3/gateway/{proxy,inference,storage,compute}`) and registered provider routes
     (`/api/v3/gateway/paid`).
   - Provider routing, rate-card resolution, scope enforcement, burst rate limiting, degraded-mode
     admission, metering reserve/commit/release, receipt issuance, and settlement recording all
     execute through the same ordered middleware stack.
   - `V3GatewayService.processPaidCall` has been removed; `V3GatewayService` retains only provider,
     route, rate-card, payout, settlement, revenue, and receipt management.
   - All public URLs (`/api/v3/gateway/paid`, `/api/v3/gateway/{proxy,inference,storage,compute}`,
     `/api/v3/gateway/challenge`) remain stable.

2. **Align `/api/v3/gateway/paid` with the x402 protocol and shared constants.**
   - Header names and asset precision constants live in one shared module:
     `shared/src/types/gateway-protocol.ts` (`@syncro/shared/gateway-protocol`), imported by both
     `@syncro/sdk` and the backend gateway.
   - Missing `PAYMENT-SIGNATURE` returns HTTP `402` with a signed `PAYMENT-REQUIRED` header
     (x402 v2 challenge for provider routes; `ChallengeDetails` for built-in challenge endpoints).
   - `PAYMENT-SIGNATURE` accepts both x402 v2 `X402SignedPaymentPayload` and v3 channel-state
     `PaymentProof` payloads.
   - Successful paid calls return `PAYMENT-RESPONSE` (standard x402 settlement receipt) while
     continuing to emit `X-SYNCRO-RECEIPT`, `X-SYNCRO-RECEIPT-URL`, and `X-Meter-Degraded` as
     SYNCRO extension headers.
   - `createPaidFetch` in `@syncro/sdk/v3` handles both x402 v2 (`accepts`) and Gateway v3
     (`ChallengeDetails`) challenge shapes.

3. **Compute amounts in exact integer base units (7 decimals for Stellar assets).**
   - `shared/src/logic/asset-units.ts` (`@syncro/shared/asset-units`) is shared across challenge
     generation, metering/pricing, and receipt helpers.

4. **Remove `apps/gateway` and add a CI import integrity check.**
   - `apps/gateway` is deleted rather than completed so the repository maintains a single gateway
     codebase.
   - `scripts/check-missing-imports.mjs` runs in CI to ensure no source file in `apps/`,
     `backend/src/v3`, `backend/src/services/v3`, `backend/src/routes/v3`,
     `backend/src/routes/v3-gateway.ts`, `sdk/src`, or shared gateway modules imports a missing
     relative module.

## Alternatives Considered

- **Move built-in routes onto `V3GatewayService.processPaidCall`**: rejected because
  `createGatewayLifecycle()` already implemented the ordered middleware stages, x402 header
  handling, and `meterUsageLedgerService` integration expected by the SDK and ops tests.
- **Keep both paths and share helpers**: rejected because divergence between auth, metering, and
  error handling is the root cause of #1983 and #1984.
- **Finish `apps/gateway` as a standalone service**: rejected because no deployment, test suite, or
  spec depends on it, and maintaining a second gateway conflicts with unifying on one pipeline.

## Consequences

- **Positive**:
  - One paid-call execution pipeline across all v3 endpoints.
  - `@syncro/sdk` `createPaidFetch` works end-to-end against registered provider routes.
  - Sub-cent Stellar prices preserve full 7-decimal precision in 402 challenges, pricing, and
    receipts.
  - Header drift and broken relative imports are caught automatically in CI.
- **Breaking / Migration Notes**:
  - Callers of `POST /api/v3/gateway/paid` must complete the x402 challenge/retry flow
    (`402 PAYMENT-REQUIRED` → retry with `PAYMENT-SIGNATURE`) instead of sending only
    `x-syncro-agent-id`.
  - `X-SYNCRO-RECEIPT` and `X-SYNCRO-RECEIPT-URL` remain available alongside `PAYMENT-RESPONSE`.
