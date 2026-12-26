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
  fxRate: number;
  fxSource: string;
  fxObservedAt: string;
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
