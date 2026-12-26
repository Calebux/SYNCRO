/**
 * Retry configuration for SDK requests
 */
export interface Logger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
  debug(message: string, meta?: Record<string, unknown>): void;
}

export interface RetryOptions {
  /** Maximum number of retry attempts (default: 3) */
  maxRetries?: number;
  /** Base delay in milliseconds for exponential backoff (default: 1000) */
  initialDelayMs?: number;
  /** Maximum delay in milliseconds for exponential backoff (default: 30000) */
  maxDelayMs?: number;
  /** HTTP status codes to retry on (default: [408, 429, 500, 502, 503, 504]) */
  retryableStatusCodes?: number[];
}

/**
 * Stellar wallet for blockchain operations
 */
export interface StellarWallet {
  publicKey?: string | (() => string);
  signTransaction?: (...args: any[]) => any;
  sign?: (...args: any[]) => any;
  [key: string]: any;
}

/**
 * Stellar keypair for blockchain operations
 */
export interface StellarKeypair {
  publicKey: string | (() => string);
  secret?: () => string;
  sign?: (...args: any[]) => any;
  [key: string]: any;
}

export interface PaidReceiptPayload {
  receiptId: string;
  requestHash: string;
  route: string;
  unit: string;
  quantity: number;
  amount: number;
  rateCardVersion: string;
  exchangeRate: number | null;
  channelId: string;
  stateNonce: number;
  timestamp: string;
  signerPublicKey: string;
  keyId: string;
  rateCardHash?: string;
}

export interface PaidReceipt extends PaidReceiptPayload {
  signature: string;
}

/**
 * Options accepted by the paid-request adapters (axios, ky, undici).
 * Wraps the options accepted by `createPaidFetch` and adds an optional
 * receipt header name (defaults to the SDK's standard receipt header).
 */
export interface PaidRequestAdapterOptions {
  /** Base URL used to resolve relative request URLs */
  baseUrl?: string;
  /** Fetch implementation to use under the hood (defaults to global fetch) */
  fetch?: typeof fetch;
  /** Optional logger for adapter diagnostics */
  logger?: Logger;
  /** Retry configuration for paid requests */
  retry?: RetryOptions;
  /** Header name used to carry the receipt (defaults to the SDK receipt header) */
  receiptHeader?: string;
  /** Any additional options forwarded to `createPaidFetch` */
  [key: string]: unknown;
}

/**
 * Typed metadata attached to responses produced by the paid-request adapters.
 * Carries the decoded receipt and the raw receipt header value.
 */
export interface PaidResponseMetadata {
  /** Decoded paid receipt, when the response included one */
  receipt?: PaidReceipt;
  /** Raw receipt header value as returned by the server */
  receiptHeader?: string;
}

/**
 * Totals for a receipt bundle, reconciled against the channel's final state.
 */
export interface ReceiptBundleTotals {
  /** Number of receipts in the bundle */
  count: number;
  /** Sum of `quantity` across all receipts */
  quantity: number;
  /** Sum of `amount` across all receipts */
  amount: number;
  /** Sum of `amount * quantity` across all receipts */
  totalAmount: number;
  /** Currency/unit of the totals (e.g. "USD", "stroops") */
  unit: string;
}

/**
 * Manifest describing a receipt bundle.
 */
export interface ReceiptBundleManifest {
  /** Bundle format version */
  version: string;
  /** Channel the receipts belong to */
  channelId: string;
  /** Final channel state nonce covered by the bundle */
  finalStateNonce: number;
  /** Final channel state hash, if available */
  finalStateHash?: string;
  /** Totals reconciled to the channel's final state */
  totals: ReceiptBundleTotals;
  /** ISO timestamp when the bundle was exported */
  exportedAt: string;
  /** Number of receipts in the bundle */
  receiptCount: number;
  /** Optional signer public key used to produce the bundle */
  signerPublicKey?: string;
}

/**
 * Portable receipt bundle: JSONL receipts plus a manifest.
 */
export interface ReceiptBundle {
  manifest: ReceiptBundleManifest;
  receipts: PaidReceipt[];
}

/**
 * Per-item result of batch receipt verification.
 */
export interface BatchReceiptVerificationResult {
  /** Index of the receipt in the input array */
  index: number;
  /** Receipt ID, when available */
  receiptId?: string;
  /** Whether the receipt verified successfully */
  valid: boolean;
  /** Error message when verification failed */
  error?: string;
  /** The verified receipt, when valid */
  receipt?: PaidReceipt;
}

/**
 * Options for `verifyReceipts`.
 */
export interface VerifyReceiptsOptions {
  /** Provider public keys to trust, keyed by key ID */
  providerKeys?: Record<string, string>;
  /** Fetch provider keys from the gateway when not cached */
  fetchProviderKeys?: boolean;
  /** Maximum number of concurrent verifications (default: 16) */
  concurrency?: number;
  /** Stop at the first invalid receipt */
  failFast?: boolean;
  /** Optional logger for progress reporting */
  logger?: Logger;
}

/**
 * Options for constructing a `PrincipalClient`.
 */
export interface PrincipalClientOptions {
  /** Gateway base URL */
  gatewayUrl: string;
  /** Principal credentials (API key or token) */
  apiKey?: string;
  /** Principal public key */
  publicKey?: string;
  /** Signer used to authenticate transactions */
  signer?: StellarWallet | StellarKeypair;
  /** Optional logger */
  logger?: Logger;
  /** Retry configuration */
  retry?: RetryOptions;
}

/**
 * Scope granted to an agent.
 */
export interface AgentScope {
  /** Route patterns the agent may call (e.g. "/v1/chat/*") */
  routes: string[];
  /** Optional unit limits per route */
  units?: Record<string, number>;
  /** Optional expiry (ISO timestamp) */
  expiresAt?: string;
}

/**
 * Input for registering an agent.
 */
export interface RegisterAgentInput {
  /** Human-readable agent name */
  name: string;
  /** Agent public key */
  publicKey: string;
  /** Initial scope for the agent */
  scope?: AgentScope;
  /** Optional metadata */
  metadata?: Record<string, unknown>;
}

/**
 * Result of registering an agent.
 */
export interface RegisterAgentResult {
  agentId: string;
  publicKey: string;
  name: string;
  scope?: AgentScope;
  createdAt: string;
}

/**
 * Input for setting an agent's scope.
 */
export interface SetScopeInput {
  agentId: string;
  scope: AgentScope;
}

/**
 * Input for setting an agent's spending cap.
 */
export interface SetCapInput {
  agentId: string;
  /** Maximum amount the agent may spend */
  amount: number;
  /** Unit of the cap (e.g. "USD") */
  unit: string;
  /** Optional period (e.g. "daily", "monthly", "total") */
  period?: string;
  /** Optional expiry (ISO timestamp) */
  expiresAt?: string;
}

/**
 * Result of setting a cap.
 */
export interface SetCapResult {
  agentId: string;
  amount: number;
  unit: string;
  period?: string;
  expiresAt?: string;
  updatedAt: string;
}

/**
 * Input for revoking an agent.
 */
export interface RevokeAgentInput {
  agentId: string;
  /** Optional reason for revocation */
  reason?: string;
}

/**
 * Result of revoking an agent.
 */
export interface RevokeAgentResult {
  agentId: string;
  revoked: boolean;
  revokedAt: string;
}

/**
 * Agent summary returned by `listAgents`.
 */
export interface AgentSummary {
  agentId: string;
  name: string;
  publicKey: string;
  scope?: AgentScope;
  revoked?: boolean;
  createdAt: string;
}

/**
 * Paginated list of agents.
 */
export interface ListAgentsResult {
  agents: AgentSummary[];
  nextCursor?: string;
}

/**
 * Cap usage for an agent.
 */
export interface CapUsage {
  agentId: string;
  /** Amount spent so far */
  spent: number;
  /** Remaining amount */
  remaining: number;
  /** Cap amount */
  limit: number;
  unit: string;
  period?: string;
  /** When the current period resets, if applicable */
  resetsAt?: string;
}

/**
 * Options for constructing a `ProviderClient`.
 */
export interface ProviderClientOptions {
  /** Gateway base URL */
  gatewayUrl: string;
  /** Provider credentials (not agent keys) */
  providerKey?: string;
  /** Provider ID */
  providerId?: string;
  /** Optional logger */
  logger?: Logger;
  /** Retry configuration */
  retry?: RetryOptions;
}

/**
 * Pagination parameters.
 */
export interface PaginationOptions {
  /** Maximum number of items per page */
  limit?: number;
  /** Opaque cursor from a previous response */
  cursor?: string;
}

/**
 * Paginated response wrapper.
 */
export interface PaginatedResult<T> {
  items: T[];
  nextCursor?: string;
  total?: number;
}

/**
 * Provider route definition.
 */
export interface ProviderRoute {
  routeId: string;
  /** Route path pattern */
  path: string;
  /** HTTP method(s) */
  method?: string;
  /** Whether the route is enabled */
  enabled?: boolean;
  /** Optional description */
  description?: string;
  /** Optional metadata */
  metadata?: Record<string, unknown>;
}

/**
 * Input for creating or updating a provider route.
 */
export interface UpsertRouteInput {
  routeId?: string;
  path: string;
  method?: string;
  enabled?: boolean;
  description?: string;
  metadata?: Record<string, unknown>;
}

/**
 * Rate card entry.
 */
export interface RateCardEntry {
  /** Route or unit the rate applies to */
  route: string;
  /** Unit of pricing (e.g. "request", "token") */
  unit: string;
  /** Price per unit */
  price: number;
  /** Currency of the price */
  currency?: string;
}

/**
 * Rate card definition.
 */
export interface RateCard {
  /** Rate card version identifier */
  version: string;
  /** Entries in the rate card */
  entries: RateCardEntry[];
  /** Optional effective timestamp */
  effectiveAt?: string;
}

/**
 * Input for setting a provider rate card.
 */
export interface SetRateCardInput {
  rateCard: RateCard;
}

/**
 * Revenue summary for a provider.
 */
export interface ProviderRevenue {
  providerId: string;
  /** Total revenue */
  total: number;
  /** Revenue for the requested period */
  periodTotal?: number;
  currency: string;
  /** Optional breakdown by route */
  byRoute?: Record<string, number>;
  /** Optional period start (ISO timestamp) */
  from?: string;
  /** Optional period end (ISO timestamp) */
  to?: string;
}

/**
 * Payout record for a provider.
 */
export interface ProviderPayout {
  payoutId: string;
  amount: number;
  currency: string;
  status: string;
  /** ISO timestamp when the payout was created */
  createdAt: string;
  /** ISO timestamp when the payout was settled, if settled */
  settledAt?: string;
  /** Optional transaction hash */
  txHash?: string;
}

/**
 * Options for querying provider revenue.
 */
export interface GetRevenueOptions {
  /** Period start (ISO timestamp) */
  from?: string;
  /** Period end (ISO timestamp) */
  to?: string;
  /** Optional grouping (e.g. "route", "day") */
  groupBy?: string;
}

/**
 * Options for querying provider payouts.
 */
export interface GetPayoutsOptions extends PaginationOptions {
  /** Filter by payout status */
  status?: string;
  /** Period start (ISO timestamp) */
  from?: string;
  /** Period end (ISO timestamp) */
  to?: string;
}

/**
 * Options for creating an agent session.
 */
export interface AgentSessionOptions {
  /** Signer used to sign the gateway challenge */
  signer: StellarWallet | StellarKeypair;
  /** Gateway base URL */
  gatewayUrl: string;
  /** Optional agent ID */
  agentId?: string;
  /** Optional logger */
  logger?: Logger;
  /** Retry configuration */
  retry?: RetryOptions;
  /** Refresh the session this many milliseconds before expiry (default: 60000) */
  refreshBufferMs?: number;
  /** Persist tokens outside memory (default: false) */
  persistTokens?: boolean;
}

/**
 * An authenticated agent session with automatic refresh.
 */
export interface AgentSession {
  /** Current session token */
  getToken(): Promise<string>;
  /** Force a refresh of the session token */
  refresh(): Promise<string>;
  /** Whether the session is currently valid */
  isValid(): boolean;
  /** Revoke/invalidate the session locally */
  close(): void;
}
