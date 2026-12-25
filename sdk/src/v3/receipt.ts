import { createPublicKey, sign as signDetached, verify as verifySignature } from "node:crypto";

export type ReceiptUnit = "second" | "minute" | "hour" | "request";

export interface IndependentReceipt {
  providerId: string;
  channelId: string;
  nonce: string;
  unit: ReceiptUnit;
  quantity: number;
  exchangeRate: number;
  amountMinor: number;
  currency: string;
  rateCard: Record<ReceiptUnit, number>;
  issuedAt: string;
  signature: string;
}

export type ReceiptCheckName =
  | "signature"
  | "amount"
  | "channel"
  | "nonce"
  | "receipt-shape";

export interface ReceiptFailure {
  check: ReceiptCheckName;
  code:
    | "INVALID_SIGNATURE"
    | "AMOUNT_MISMATCH"
    | "CHANNEL_MISMATCH"
    | "NONCE_MISMATCH"
    | "MALFORMED_RECEIPT";
  message: string;
  expected?: string | number;
  actual?: string | number;
}

export interface VerifyReceiptInput {
  receipt: IndependentReceipt;
  providerPublicKeyPem: string;
  expectedChannelId: string;
  expectedNonce: string;
}

export interface VerifyReceiptResult {
  ok: boolean;
  derivedAmountMinor?: number;
  failures: ReceiptFailure[];
}

export function canonicalizeReceiptForSigning(receipt: IndependentReceipt): string {
  const payload = {
    providerId: receipt.providerId,
    channelId: receipt.channelId,
    nonce: receipt.nonce,
    unit: receipt.unit,
    quantity: receipt.quantity,
    exchangeRate: receipt.exchangeRate,
    amountMinor: receipt.amountMinor,
    currency: receipt.currency,
    issuedAt: receipt.issuedAt,
    rateCard: Object.keys(receipt.rateCard)
      .sort()
      .reduce<Record<string, number>>((acc, key) => {
        acc[key] = receipt.rateCard[key as ReceiptUnit];
        return acc;
      }, {}),
  };
  return JSON.stringify(payload);
}

type ParsedPublicKey = ReturnType<typeof createPublicKey>;

export type ProviderKeyCache = Map<string, ParsedPublicKey>;

export function createProviderKeyCache(): ProviderKeyCache {
  return new Map<string, ParsedPublicKey>();
}

function getParsedPublicKey(
  providerPublicKeyPem: string,
  cache?: ProviderKeyCache,
): ParsedPublicKey | null {
  if (cache) {
    const cached = cache.get(providerPublicKeyPem);
    if (cached) {
      return cached;
    }
  }
  try {
    const parsed = createPublicKey(providerPublicKeyPem);
    cache?.set(providerPublicKeyPem, parsed);
    return parsed;
  } catch {
    return null;
  }
}

function verifyDetachedSignature(
  payload: string,
  signatureHex: string,
  providerPublicKeyPem: string,
  cache?: ProviderKeyCache,
): boolean {
  const key = getParsedPublicKey(providerPublicKeyPem, cache);
  if (!key) {
    return false;
  }
  try {
    return verifySignature(
      null,
      Buffer.from(payload, "utf8"),
      key,
      Buffer.from(signatureHex, "hex"),
    );
  } catch {
    return false;
  }
}

function deriveAmountMinor(receipt: IndependentReceipt): number | null {
  const rate = receipt.rateCard[receipt.unit];
  if (typeof rate !== "number" || Number.isNaN(rate)) {
    return null;
  }
  return Math.round(rate * receipt.quantity * receipt.exchangeRate);
}

export function verifyReceipt(
  input: VerifyReceiptInput,
  keyCache?: ProviderKeyCache,
): VerifyReceiptResult {
  const { receipt, providerPublicKeyPem, expectedChannelId, expectedNonce } = input;
  const failures: ReceiptFailure[] = [];

  const derivedAmountMinor = deriveAmountMinor(receipt);
  if (derivedAmountMinor === null) {
    failures.push({
      check: "receipt-shape",
      code: "MALFORMED_RECEIPT",
      message: `No rate card entry found for unit "${receipt.unit}".`,
    });
  }

  if (receipt.channelId !== expectedChannelId) {
    failures.push({
      check: "channel",
      code: "CHANNEL_MISMATCH",
      message: "Receipt channel does not match expected channel.",
      expected: expectedChannelId,
      actual: receipt.channelId,
    });
  }

  if (receipt.nonce !== expectedNonce) {
    failures.push({
      check: "nonce",
      code: "NONCE_MISMATCH",
      message: "Receipt nonce does not match expected nonce.",
      expected: expectedNonce,
      actual: receipt.nonce,
    });
  }

  if (derivedAmountMinor !== null && derivedAmountMinor !== receipt.amountMinor) {
    failures.push({
      check: "amount",
      code: "AMOUNT_MISMATCH",
      message: "Receipt amount does not match derived amount.",
      expected: derivedAmountMinor,
      actual: receipt.amountMinor,
    });
  }

  const payload = canonicalizeReceiptForSigning(receipt);
  const signatureOk = verifyDetachedSignature(
    payload,
    receipt.signature,
    providerPublicKeyPem,
    keyCache,
  );
  if (!signatureOk) {
    failures.push({
      check: "signature",
      code: "INVALID_SIGNATURE",
      message: "Receipt signature could not be verified against the provider key.",
    });
  }

  return {
    ok: failures.length === 0,
    derivedAmountMinor: derivedAmountMinor ?? undefined,
    failures,
  };
}

export interface VerifyReceiptsBatchInput {
  items: VerifyReceiptInput[];
  /**
   * Optional shared cache of parsed provider public keys. Reusing a cache across
   * batches avoids re-parsing the same PEM for every receipt.
   */
  keyCache?: ProviderKeyCache;
}

export interface VerifyReceiptsBatchItemResult extends VerifyReceiptResult {
  index: number;
  receiptId: string;
}

export interface VerifyReceiptsBatchSummary {
  total: number;
  ok: number;
  failed: number;
  distinctProviderKeys: number;
}

export interface VerifyReceiptsBatchResult {
  ok: boolean;
  results: VerifyReceiptsBatchItemResult[];
  summary: VerifyReceiptsBatchSummary;
}

function receiptIdFor(receipt: IndependentReceipt): string {
  return `${receipt.providerId}:${receipt.channelId}:${receipt.nonce}`;
}

/**
 * Verifies many receipts in one pass, parsing each distinct provider public key
 * at most once. Budget: 10k receipts should complete well within 60 seconds on a
 * typical CI runner (see docs/receipts.md).
 */
export function verifyReceiptsBatch(input: VerifyReceiptsBatchInput): VerifyReceiptsBatchResult {
  const cache = input.keyCache ?? createProviderKeyCache();
  const results: VerifyReceiptsBatchItemResult[] = [];
  let okCount = 0;

  for (let index = 0; index < input.items.length; index += 1) {
    const item = input.items[index];
    const result = verifyReceipt(item, cache);
    if (result.ok) {
      okCount += 1;
    }
    results.push({
      index,
      receiptId: receiptIdFor(item.receipt),
      ...result,
    });
  }

  const total = input.items.length;
  return {
    ok: okCount === total,
    results,
    summary: {
      total,
      ok: okCount,
      failed: total - okCount,
      distinctProviderKeys: cache.size,
    },
  };
}
