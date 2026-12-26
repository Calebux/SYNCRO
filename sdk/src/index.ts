// ─────────────────────────────────────────────────────────────────────────────
// @syncro/sdk v3 — Payments & utility surface
//
// This package exports the v3 payments API, webhook helpers, receipt
// verification, Stellar memo utilities, Soroban contract bindings,
// route pricing, and channel management.  Subscription APIs have been
// removed in this major version; see the deprecation note in the README.
//
// ZK payment proofs are out of v3 scope (the zk-payment-verifier contract
// is not part of the v3 component list), so `sdk/src/zk` is no longer part
// of the public export surface.  See docs/adr for the recorded decision.
// ─────────────────────────────────────────────────────────────────────────────

export {
  SyncroError,
  ValidationError,
  AuthError,
  NetworkError,
  RpcError,
  ContractError,
  NotFoundError,
  createApiError,
  resolveContractErrorVariant,
  withRetry,
  computeBackoffDelay,
} from "./errors.js";
export type { RetryPolicy, ProblemDetails } from "./errors.js";

export {
  verifyWebhookSignature,
  parseWebhookHeaders,
  parseVerifiedWebhookEvent,
  createWebhookHandler,
  SYNCRO_WEBHOOK_HEADERS,
} from "./webhooks.js";
export type {
  SyncroWebhookEventType,
  SyncroWebhookEventPayloadMap,
  SyncroWebhookEnvelope,
  SyncroWebhookEvent,
  SyncroWebhookDeliveryHeaders,
  WebhookHeaderInput,
} from "./webhooks.js";

export {
  decodeReceiptHeader,
  verifyReceipt,
  verifyReceiptRateCardHash,
  verifyReceipts,
  exportReceiptBundle,
  importReceiptBundle,
  RECEIPT_BUNDLE_FORMAT_VERSION,
  RECEIPT_BUNDLE_MANIFEST_FILENAME,
  RECEIPT_BUNDLE_RECEIPTS_FILENAME,
  DEFAULT_BATCH_VERIFY_TIME_BUDGET_MS,
} from "./receipts.js";
export type {
  ReceiptVerificationResult,
  BatchVerifyOptions,
  BatchVerifyResult,
  ReceiptBundleManifest,
  ReceiptBundleTotals,
  ReceiptBundleExportOptions,
  ReceiptBundleImportOptions,
  ImportedReceiptBundle,
} from "./receipts.js";

export {
  buildSyncroMemo,
  parseSyncroMemo,
  validateSyncroMemo,
  verifyTransactionMemo,
  hashSubscriptionId,
  resolveMemoOperationFromSubscriptionAction,
  resolveMemoOperationFromMethod,
  SYNCRO_MEMO_VERSION,
} from "./stellar/memo.js";
export type {
  SyncroMemoTypeCode,
  SyncroMemoParts,
  ParsedSyncroMemo,
  SyncroMemoOperation,
  StellarTransactionReceipt,
} from "./stellar/memo.js";

export {
  buildContractInvoke,
} from "./generated/index.js";
export type {
  GeneratedContractMap,
  ContractInvokeParams,
  BuiltTransaction,
} from "./generated/index.js";

export {
  pricing,
  metered,
  hostedGateway,
} from "./provider/index.js";
export type {
  RoutePricingRule,
  PricingDeclarationInput,
  PricingDeclaration,
  RoutePricing,
  SyncroReceipt,
  FailureMode,
  FailureHandler,
  MeteredOptions,
  HostedGatewayConfig,
} from "./provider/index.js";

export {
  CHANNEL_SCOPE,
  ChannelClient,
  ChannelScopeError,
} from "./channels/index.js";
export type {
  AutoTopUpConfig,
  ChallengePeriod,
  ChannelBalance,
  ChannelClientOptions,
  ChannelInvocation,
  ChannelLifecycleState,
  ChannelOperation,
  ChannelScope,
  ChannelTransport,
  ChannelView,
  CloseResult,
  EnsureFundedResult,
  InitiateCloseInput,
  OpenChannelInput,
} from "./channels/index.js";

export type {
  RetryOptions,
  StellarWallet,
  StellarKeypair,
  PaidReceipt,
  PaidReceiptPayload,
  PaidRequestAdapterOptions,
  PaidResponseMetadata,
} from "./types.js";

// ─── Paid-request adapters (issue #1810) ─────────────────────────────────────
export {
  createAxiosPaidInterceptors,
  createKyPaidAdapter,
  createUndiciPaidDispatcher,
} from "./paid-adapters.js";
// ─── Principal management (issue #1802) ──────────────────────────────────────
export {
  PrincipalClient,
  AGENT_SCOPES,
  validateAgentScope,
} from "./principal/index.js";
export type {
  AgentScope,
  AgentRegistrationInput,
  RegisteredAgent,
  AgentListOptions,
  AgentListPage,
  AgentCapInput,
  AgentCapView,
  AgentCapUsage,
  PrincipalClientOptions,
  PrincipalTransport,
  RevokeAgentResult,
} from "./principal/index.js";

// ─── Provider management (issue #1803) ───────────────────────────────────────
export {
  ProviderClient,
  ProviderAuthError,
  ProviderRouteError,
  ProviderRateCardError,
  ProviderPayoutError,
  mapProviderGatewayError,
} from "./provider-client/index.js";
export type {
  ProviderClientOptions,
  ProviderTransport,
  ProviderCredentials,
  ProviderRoute,
  ProviderRouteInput,
  ProviderRouteListOptions,
  ProviderRoutePage,
  ProviderRateCard,
  ProviderRateCardInput,
  ProviderRevenueQuery,
  ProviderRevenueSummary,
  ProviderPayout,
  ProviderPayoutListOptions,
  ProviderPayoutPage,
} from "./provider-client/index.js";

// ─── Agent sessions (issue #1808) ────────────────────────────────────────────
export {
  createAgentSession,
  AgentSession,
  SessionAuthError,
  DEFAULT_SESSION_REFRESH_SKEW_MS,
} from "./session/index.js";
export type {
  AgentSessionOptions,
  AgentSessionSigner,
  AgentSessionState,
  AgentSessionToken,
  AgentSessionTransport,
} from "./session/index.js";

// ─── Merkle receipt commitments (issue #1800) ────────────────────────────────
export {
  hashLeaf,
  buildReceiptTree,
  generateProof,
  verifyInclusion,
  buildSettlementRecord,
} from "./merkle.js";
export type {
  Receipt,
  MerkleSibling,
  MerkleProof,
  SettlementRecord,
} from "./merkle.js";
