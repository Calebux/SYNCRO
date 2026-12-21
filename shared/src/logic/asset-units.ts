/**
 * Exact integer base-unit conversions for gateway challenges, pricing, and receipts.
 *
 * All Stellar assets use 7 decimals (1 unit = 10_000_000 stroops). Computing
 * challenge and billable amounts in bigint base units avoids cent-rounding bugs
 * that turn micro-priced routes (e.g. 0.00001 / token) into 0.
 *
 * Pure deterministic logic — safe for Node, browser, and edge runtimes.
 */

import { DEFAULT_GATEWAY_ASSET_DECIMALS, STELLAR_ASSET_DECIMALS } from '../types/gateway-protocol';

const KNOWN_ASSET_DECIMALS: Readonly<Record<string, number>> = {
  XLM: STELLAR_ASSET_DECIMALS,
  NATIVE: STELLAR_ASSET_DECIMALS,
  USDC: STELLAR_ASSET_DECIMALS,
  EURC: STELLAR_ASSET_DECIMALS,
};

/**
 * Resolve the decimal places for an asset identifier such as
 * `USDC:GA5Z...`, `XLM`, `XLM:native`, or `native`.
 * Defaults to Stellar's 7 decimals (stroops).
 */
export function resolveAssetDecimals(asset: string): number {
  if (!asset || typeof asset !== 'string') {
    return DEFAULT_GATEWAY_ASSET_DECIMALS;
  }
  const code = asset.split(':')[0]!.trim().toUpperCase();
  return KNOWN_ASSET_DECIMALS[code] ?? DEFAULT_GATEWAY_ASSET_DECIMALS;
}

function assertValidDecimals(decimals: number): void {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 100) {
    throw new RangeError(`Asset decimals must be an integer between 0 and 100 (got ${decimals}).`);
  }
}

/**
 * Convert a decimal number or string (including scientific notation like `1e-7`)
 * into an exact `{ digits: bigint; scale: number }` representation without
 * floating-point multiplication loss.
 */
function parseDecimalParts(value: number | string): { digits: bigint; scale: number } {
  const raw = typeof value === 'number'
    ? (() => {
        if (!Number.isFinite(value) || value < 0) {
          throw new RangeError(`Amount must be a finite non-negative number (got ${value}).`);
        }
        return value.toString();
      })()
    : value.trim();

  const match = raw.match(/^(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/);
  if (!match) {
    throw new RangeError(`Invalid non-negative decimal value: ${raw}`);
  }

  const intPart = match[1]!;
  const fracPart = match[2] ?? '';
  const exponent = match[3] ? Number.parseInt(match[3], 10) : 0;

  if (!Number.isSafeInteger(exponent)) {
    throw new RangeError(`Decimal exponent out of range: ${raw}`);
  }

  const combined = `${intPart}${fracPart}`.replace(/^0+/, '') || '0';
  const rawScale = fracPart.length - exponent;
  if (rawScale >= 0) {
    return { digits: BigInt(combined), scale: rawScale };
  }
  return { digits: BigInt(combined) * (10n ** BigInt(-rawScale)), scale: 0 };
}

/**
 * Convert a decimal amount to integer base units at `decimals` precision.
 * Rounds half-up only when the input carries more fractional digits than `decimals`.
 */
export function decimalToBaseUnits(
  decimalAmount: number | string,
  decimals: number = DEFAULT_GATEWAY_ASSET_DECIMALS,
): bigint {
  assertValidDecimals(decimals);
  const { digits, scale } = parseDecimalParts(decimalAmount);
  if (digits === 0n) return 0n;

  if (scale <= decimals) {
    return digits * (10n ** BigInt(decimals - scale));
  }

  const divisor = 10n ** BigInt(scale - decimals);
  const quotient = digits / divisor;
  const remainder = digits % divisor;
  return remainder * 2n >= divisor ? quotient + 1n : quotient;
}

/**
 * Multiply a billable unit count by a decimal unit price directly in integer base units.
 * Avoids intermediate floating-point rounding (e.g. cent rounding).
 */
export function multiplyToBaseUnits(
  units: number | bigint,
  unitPrice: number | string,
  decimals: number = DEFAULT_GATEWAY_ASSET_DECIMALS,
): bigint {
  assertValidDecimals(decimals);
  const unitParts = typeof units === 'bigint'
    ? (() => {
        if (units < 0n) throw new RangeError(`Units must be non-negative (got ${units}).`);
        return { digits: units, scale: 0 };
      })()
    : parseDecimalParts(units);
  const priceParts = parseDecimalParts(unitPrice);

  const productDigits = unitParts.digits * priceParts.digits;
  const productScale = unitParts.scale + priceParts.scale;
  if (productDigits === 0n) return 0n;

  if (productScale <= decimals) {
    return productDigits * (10n ** BigInt(decimals - productScale));
  }

  const divisor = 10n ** BigInt(productScale - decimals);
  const quotient = productDigits / divisor;
  const remainder = productDigits % divisor;
  return remainder * 2n >= divisor ? quotient + 1n : quotient;
}

/**
 * Format integer base units as a canonical plain decimal string without trailing zeros
 * and without scientific notation (e.g. `1n` at 7 decimals -> `'0.0000001'`).
 */
export function baseUnitsToDecimalString(
  baseUnits: bigint,
  decimals: number = DEFAULT_GATEWAY_ASSET_DECIMALS,
): string {
  assertValidDecimals(decimals);
  if (baseUnits === 0n) return '0';
  const negative = baseUnits < 0n;
  const abs = negative ? -baseUnits : baseUnits;

  if (decimals === 0) {
    return `${negative ? '-' : ''}${abs.toString()}`;
  }

  const padded = abs.toString().padStart(decimals + 1, '0');
  const intPart = padded.slice(0, -decimals);
  const fracPart = padded.slice(-decimals).replace(/0+$/, '');
  const formatted = fracPart.length > 0 ? `${intPart}.${fracPart}` : intPart;
  return `${negative ? '-' : ''}${formatted}`;
}

/**
 * Convert integer base units to a JavaScript number via the exact decimal string.
 */
export function baseUnitsToDecimalNumber(
  baseUnits: bigint,
  decimals: number = DEFAULT_GATEWAY_ASSET_DECIMALS,
): number {
  return Number(baseUnitsToDecimalString(baseUnits, decimals));
}

export interface ComputedBaseUnitAmount {
  decimals: number;
  baseUnits: bigint;
  baseUnitsString: string;
  decimalString: string;
  decimalNumber: number;
}

/**
 * Exact arbitrary-precision comparison of two non-negative decimal values
 * without rounding. Returns -1 if a < b, 0 if a === b, 1 if a > b.
 */
export function compareDecimalAmounts(a: number | string, b: number | string): -1 | 0 | 1 {
  const left = parseDecimalParts(a);
  const right = parseDecimalParts(b);
  const maxScale = Math.max(left.scale, right.scale);
  const leftScaled = left.digits * (10n ** BigInt(maxScale - left.scale));
  const rightScaled = right.digits * (10n ** BigInt(maxScale - right.scale));
  if (leftScaled < rightScaled) return -1;
  if (leftScaled > rightScaled) return 1;
  return 0;
}

/**
 * Shared pricing / challenge / receipt helper: compute exact integer base units
 * and decimal representations from `units`, `unitPrice`, and `asset`.
 */
export function computeAssetAmount(
  units: number | bigint,
  unitPrice: number | string,
  asset: string,
): ComputedBaseUnitAmount {
  const decimals = resolveAssetDecimals(asset);
  const baseUnits = multiplyToBaseUnits(units, unitPrice, decimals);
  const decimalString = baseUnitsToDecimalString(baseUnits, decimals);
  return {
    decimals,
    baseUnits,
    baseUnitsString: baseUnits.toString(),
    decimalString,
    decimalNumber: Number(decimalString),
  };
}
