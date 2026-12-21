/**
 * Canonical protocol header names and asset precision constants shared by
 * `@syncro/sdk` (consumer) and the SYNCRO v3 Gateway (provider).
 *
 * Pure constants and types only — safe for Node, browser, and edge runtimes.
 */

export const GATEWAY_PROTOCOL_HEADERS = {
  /** HTTP 402 response header carrying the signed payment challenge (base64 JSON). */
  PAYMENT_REQUIRED: 'PAYMENT-REQUIRED',
  /** Retry request header carrying the signed payment proof / x402 payload (base64 JSON). */
  PAYMENT_SIGNATURE: 'PAYMENT-SIGNATURE',
  /** HTTP 200 response header carrying the x402 settlement receipt (base64 JSON). */
  PAYMENT_RESPONSE: 'PAYMENT-RESPONSE',
  /** Extension header carrying the compact inline signed v3 PaidReceipt (base64url JSON). */
  INLINE_RECEIPT: 'X-SYNCRO-RECEIPT',
  /** Extension header pointing at the retrievable full v3 PaidReceipt record. */
  RECEIPT_URL: 'X-SYNCRO-RECEIPT-URL',
  /** Extension header emitted when a call was served while the counter store was degraded. */
  METER_DEGRADED: 'X-Meter-Degraded',
  /** Standard retry backoff header emitted on retryable gateway errors. */
  RETRY_AFTER: 'Retry-After',
  /** Client idempotency header propagated by GatewayClient. */
  IDEMPOTENCY_KEY: 'idempotency-key',
  /** Agent identifier hint header. */
  AGENT_ID: 'x-syncro-agent-id',
  /** Provider authentication key header for provider management endpoints. */
  PROVIDER_KEY: 'x-provider-key',
  /** Legacy/provider middleware payment proof header. */
  PROVIDER_PAYMENT_PROOF: 'X-Syncro-Payment-Proof',
} as const;

export type GatewayProtocolHeaderName =
  (typeof GATEWAY_PROTOCOL_HEADERS)[keyof typeof GATEWAY_PROTOCOL_HEADERS];

/** Standard decimal precision for Stellar assets (1 XLM/issued unit = 10^7 stroops). */
export const STELLAR_ASSET_DECIMALS = 7;

/** Default decimals used when resolving a Stellar-denominated gateway settlement asset. */
export const DEFAULT_GATEWAY_ASSET_DECIMALS = STELLAR_ASSET_DECIMALS;
