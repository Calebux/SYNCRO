import { verify as verifySignature } from "node:crypto";
import { Money } from "../money.js";

export type ReceiptUnit = "second" | "minute" | "hour" | "request";

export interface IndependentReceipt {
  providerId: string;
  channelId: string;
  nonce: string;
  unit: ReceiptUnit;
  quantity: number;
  exchangeRate: number;
  amountMinor: Money;
  currency: string;
  rateCard: Record<ReceiptUnit, Money>;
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
  expected?: string | Money;
  actual?: string | Money;
}

export interface VerifyReceiptInput {
  receipt: IndependentReceipt;
  providerPublicKeyPem: string;
  expectedChannelId: string;
  expectedNonce: string;
}

export interface VerifyReceiptResult {
  ok: boolean;
  derivedAmountMinor?: Money;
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
    amountMinor: receipt.amountMinor.toJSON(),
    currency: receipt.currency,
    issuedAt: receipt.issuedAt,
    rateCard: Object.keys(receipt.rateCard)
      .sort()
      .reduce<Record<string, unknown>>((acc, key) => {
        acc[key] = receipt.rateCard[key as ReceiptUnit].toJSON();
        return acc;
      }, {}),
  };
  return JSON.stringify(payload);
}

function verifyDetachedSignature(
  payload: string,
  signatureHex: string,
  providerPublicKeyPem: string,
): boolean {
  try {
    return verifySignature(
      null,
      Buffer.from(payload, "utf8"),
      providerPublicKeyPem,
      Buffer.from(signatureHex, "hex"),
    );
  } catch {
    return false;
  }
}

function deriveAmountMinor(receipt: IndependentReceipt): Money | null {
  const rate = receipt.rateCard[receipt.unit];
  if (!(rate instanceof Money) || !Number.isFinite(receipt.quantity) || !Number.isFinite(receipt.exchangeRate)) {
    return null;
  }
  if (
    rate.assetCode !== receipt.amountMinor.assetCode
    || rate.assetCode !== receipt.currency
    || rate.decimals !== receipt.amountMinor.decimals
  ) {
    return null;
  }
  const quantity = decimalRatio(receipt.quantity);
  const exchangeRate = decimalRatio(receipt.exchangeRate);
  if (!quantity || !exchangeRate) return null;
  const numerator = rate.minorUnits * quantity.numerator * exchangeRate.numerator;
  const denominator = quantity.denominator * exchangeRate.denominator;
  const roundedUnits = roundRatio(numerator, denominator);
  return new Money(roundedUnits, rate.assetCode, rate.decimals);
}

function decimalRatio(value: number): { numerator: bigint; denominator: bigint } | null {
  if (!Number.isFinite(value)) return null;
  const text = value.toString().toLowerCase();
  const match = /^(-?)(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/.exec(text);
  if (!match) return null;
  const sign = match[1] === "-" ? -1n : 1n;
  const fraction = match[3] ?? "";
  const exponent = Number(match[4] ?? "0") - fraction.length;
  let numerator = BigInt(`${match[2]}${fraction}`) * sign;
  let denominator = 1n;
  if (exponent >= 0) numerator *= 10n ** BigInt(exponent);
  else denominator = 10n ** BigInt(-exponent);
  return { numerator, denominator };
}

function roundRatio(numerator: bigint, denominator: bigint): bigint {
  const quotient = numerator / denominator;
  const remainder = numerator % denominator;
  const absoluteRemainder = remainder < 0n ? -remainder : remainder;
  if (absoluteRemainder * 2n < denominator) return quotient;
  if (numerator >= 0n) return quotient + 1n;
  return absoluteRemainder * 2n === denominator ? quotient : quotient - 1n;
}

export function verifyReceipt(input: VerifyReceiptInput): VerifyReceiptResult {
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

  if (
    derivedAmountMinor !== null
    && (derivedAmountMinor.assetCode !== receipt.amountMinor.assetCode
      || derivedAmountMinor.decimals !== receipt.amountMinor.decimals
      || derivedAmountMinor.minorUnits !== receipt.amountMinor.minorUnits)
  ) {
    failures.push({
      check: "amount",
      code: "AMOUNT_MISMATCH",
      message: "Receipt amount does not match derived amount.",
      expected: derivedAmountMinor,
      actual: receipt.amountMinor,
    });
  }

  const payload = canonicalizeReceiptForSigning(receipt);
  const signatureOk = verifyDetachedSignature(payload, receipt.signature, providerPublicKeyPem);
  if (!signatureOk) {
    failures.push({
      check: "signature",
      code: "INVALID_SIGNATURE",
      message: "Receipt signature could not be verified against the provider key.",
    });
  }

  return {
    ok: failures.length === 0,
    ...(derivedAmountMinor === null ? {} : { derivedAmountMinor }),
    failures,
  };
}
