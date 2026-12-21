export {
  GATEWAY_PROTOCOL_HEADERS,
  STELLAR_ASSET_DECIMALS,
  DEFAULT_GATEWAY_ASSET_DECIMALS,
  type GatewayProtocolHeaderName,
} from "@syncro/shared/gateway-protocol";

export {
  verifyReceipt,
  type IndependentReceipt,
  type VerifyReceiptInput,
  type VerifyReceiptResult,
  type ReceiptFailure,
} from "./receipt.js";

export { GatewayClient, type GatewayClientOptions } from "./gateway-client.js";
export {
  LogicalCallManager,
  IdempotencyKeyReuseError,
  type DefaultRetryPolicy,
  type RetryAttemptContext,
  type LogicalCallOptions,
} from "./retry.js";

export {
  GatewaySdkError,
  GatewayPaymentRequiredError,
  GatewayKeyMissingError,
  GatewayKeyInvalidError,
  GatewayRateLimitedError,
  GatewayChannelExhaustedError,
  GatewayKeyRevokedError,
  GatewayScopeDeniedError,
  GatewayGrantExpiredError,
  GatewayCapExceededError,
  GatewayMeterInsufficientError,
  GatewayUpstreamUnavailableError,
  GatewayMeterDegradedError,
  GatewayBadRequestError,
  GatewayUnauthorizedError,
  GatewayInternalError,
  createGatewayErrorFromCode,
  createGatewayErrorFromHttpStatus,
  getGatewayRetrySemantics,
  isGatewayErrorCode,
  type GatewayErrorCode,
  type GatewayErrorDetails,
  type GeneratedGatewayError,
} from "../generated/gateway-errors.js";

export {
  createPaidFetch,
  parsePaymentRequiredHeader,
  serialisePaymentRequiredHeader,
  serializePaymentRequiredHeader,
  parsePaymentSignatureHeader,
  serialisePaymentSignatureHeader,
  serializePaymentSignatureHeader,
  parsePaymentResponseHeader,
  serialisePaymentResponseHeader,
  serializePaymentResponseHeader,
  isValidPaymentRequirement,
  isCompletePaymentRequirement,
  isValidPaymentRequired,
  isValidSignedPaymentPayload,
  isValidPaymentReceipt,
  canonicalizeJson,
  type PaidFetchConfig,
  type PaidResponse,
  type PaymentReceipt,
  type X402PaymentRequirement,
  type X402ResourceDescriptor,
  type X402PaymentRequired,
  type X402PaymentPayload,
  type X402SignedPaymentPayload,
  type X402SettlementResponse,
} from "./paid-fetch.js";
