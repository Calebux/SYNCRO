export const ROUTE_UNITS = ['call', 'token', 'byte', 'second'] as const;

export type RouteUnit = (typeof ROUTE_UNITS)[number];

/** A marginal price band. null means the final band has no upper limit. */
export interface PricingTier {
  upToUnits: number | null;
  priceStroops: number;
}

export interface PricingSchedule {
  /** Number of units included free on each paid call. */
  freeUnits?: number;
  /** Marginal bands applied after the free units have been consumed. */
  tiers?: PricingTier[];
}

export function assertPositiveSafeInteger(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive safe integer`);
  }
}

export function validatePricingSchedule(schedule: PricingSchedule, fallbackPriceStroops: number): void {
  assertPositiveSafeInteger(fallbackPriceStroops, 'priceStroops');
  const freeUnits = schedule.freeUnits ?? 0;
  if (!Number.isSafeInteger(freeUnits) || freeUnits < 0) {
    throw new RangeError('freeUnits must be a non-negative safe integer');
  }
  if (schedule.tiers === undefined) return;
  if (!Array.isArray(schedule.tiers) || schedule.tiers.length === 0) {
    throw new RangeError('tiers must contain at least one pricing tier');
  }
  let previousLimit = 0;
  schedule.tiers.forEach((tier, index) => {
    assertPositiveSafeInteger(tier.priceStroops, `tiers[${index}].priceStroops`);
    if (tier.upToUnits === null) {
      if (index !== schedule.tiers!.length - 1) {
        throw new RangeError('only the final pricing tier may have an unlimited upper bound');
      }
    } else {
      assertPositiveSafeInteger(tier.upToUnits, `tiers[${index}].upToUnits`);
      if (tier.upToUnits <= previousLimit) {
        throw new RangeError('tier upper bounds must be strictly increasing');
      }
      previousLimit = tier.upToUnits;
    }
  });
  if (schedule.tiers[schedule.tiers.length - 1].upToUnits !== null) {
    throw new RangeError('the final pricing tier must have an unlimited upper bound');
  }
}

export function roundBillableUnits(quantity: number): number {
  if (!Number.isFinite(quantity) || quantity < 0) {
    throw new RangeError('measured quantity must be a finite non-negative number');
  }
  const rounded = Math.max(1, Math.ceil(quantity));
  assertPositiveSafeInteger(rounded, 'billable units');
  return rounded;
}

/**
 * Calculate the gateway charge using integer stroops. Tiers are marginal:
 * each tier price applies only to units above the preceding tier boundary.
 * Free units are deducted before applying the paid tiers.
 */
export function calculateChargeStroops(
  priceStroops: number,
  units: number,
  schedule: PricingSchedule = {},
): number {
  assertPositiveSafeInteger(priceStroops, 'priceStroops');
  assertPositiveSafeInteger(units, 'units');
  validatePricingSchedule(schedule, priceStroops);
  const billableUnits = Math.max(0, units - (schedule.freeUnits ?? 0));
  if (billableUnits === 0) return 0;

  const tiers = schedule.tiers ?? [{ upToUnits: null, priceStroops }];
  let remaining = billableUnits;
  let previousLimit = 0;
  let amount = 0;
  for (const tier of tiers) {
    const capacity = tier.upToUnits === null ? remaining : Math.min(remaining, tier.upToUnits - previousLimit);
    const tierAmount = capacity * tier.priceStroops;
    if (!Number.isSafeInteger(tierAmount) || !Number.isSafeInteger(amount + tierAmount)) {
      throw new RangeError('charge exceeds the maximum safe integer stroops');
    }
    amount += tierAmount;
    remaining -= capacity;
    if (remaining === 0) break;
    if (tier.upToUnits !== null) previousLimit = tier.upToUnits;
  }
  if (remaining > 0) throw new RangeError('pricing tiers do not cover all billable units');
  return amount;
}

/**
 * Closed grammar for `quantityExtractor` strings.
 *
 * Supported forms (the same grammar the client's `previewCallCost` and the
 * route-registration API accept — previously the backend used a legacy `$.path`
 * syntax that diverged from the rest of the codebase):
 *
 *   - `constant:N`      — literal numeric quantity N (must be a finite positive number)
 *   - `json:<path>`     — dotted path into the upstream JSON response body
 *   - `header:<name>`   — HTTP response header value (case-insensitive)
 *   - `bytes:response`  — raw response byte length
 *
 * Extractor strings are validated at route registration time and treated as
 * opaque thereafter; this function is the single evaluation point.
 */
const JSON_PATH_SEGMENT = /^[A-Za-z_][A-Za-z0-9_-]*$/;
const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;
const NUMERIC = /^-?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/;

export type ParsedQuantityExtractor =
  | { kind: 'constant'; value: number }
  | { kind: 'json'; segments: string[] }
  | { kind: 'header'; name: string }
  | { kind: 'bytes' };

/**
 * Validate a `quantityExtractor` string against the closed grammar above
 * without evaluating it, so routes are rejected at registration instead of
 * on their first paid call (#1951). Throws `invalid quantityExtractor ...`.
 */
export function parseQuantityExtractor(extractor: string): ParsedQuantityExtractor {
  const fail = (reason: string): never => {
    throw new Error(`invalid quantityExtractor "${extractor}": ${reason}`);
  };
  if (typeof extractor !== 'string' || extractor.length === 0) fail('must be a non-empty string');
  const sep = extractor.indexOf(':');
  if (sep === -1) fail('expected constant:N, json:<path>, header:<name> or bytes:response');
  const form = extractor.slice(0, sep);
  const arg = extractor.slice(sep + 1);
  switch (form) {
    case 'constant': {
      const value = Number(arg);
      if (!NUMERIC.test(arg) || !Number.isFinite(value) || value < 0) fail('constant needs a finite non-negative number');
      return { kind: 'constant', value };
    }
    case 'json': {
      const segments = arg.split('.');
      if (arg.length === 0 || segments.some((segment) => !JSON_PATH_SEGMENT.test(segment))) fail('invalid JSON path');
      return { kind: 'json', segments };
    }
    case 'header':
      if (arg.length === 0 || !HEADER_NAME.test(arg)) fail('invalid header name');
      return { kind: 'header', name: arg.toLowerCase() };
    case 'bytes':
      if (arg !== 'response') fail('only bytes:response is supported');
      return { kind: 'bytes' };
    default:
      return fail(`unsupported form "${form}"`);
  }
}

export function extractMeasuredQuantity(
  extractor: string,
  responseBody: unknown,
  responseHeaders?: Record<string, string | undefined>,
  responseBytes?: number,
): number {
  if (typeof extractor !== 'string' || extractor.length === 0) {
    throw new Error(`quantity extractor must be a non-empty string`);
  }

  const sep = extractor.indexOf(':');
  if (sep === -1) {
    throw new Error(`unsupported quantity extractor: "${extractor}"`);
  }

  const form = extractor.slice(0, sep);
  const arg = extractor.slice(sep + 1);

  switch (form) {
    case 'constant': {
      if (!NUMERIC.test(arg)) {
        throw new Error(`quantity extractor "constant:" requires a numeric value, got "${arg}"`);
      }
      const value = Number(arg);
      if (!Number.isFinite(value) || value < 0) {
        throw new Error(`quantity extractor "constant:" value must be a finite non-negative number`);
      }
      return value;
    }

    case 'json': {
      if (arg.length === 0) {
        throw new Error(`quantity extractor "json:" requires a non-empty path`);
      }
      const segments = arg.split('.');
      for (const segment of segments) {
        if (!JSON_PATH_SEGMENT.test(segment)) {
          throw new Error(`quantity extractor "json:" invalid path segment "${segment}" in "json:${arg}"`);
        }
      }
      if (typeof responseBody !== 'object' || responseBody === null) {
        throw new Error(`quantity extractor "json:${arg}" requires a JSON object response body`);
      }
      let current: unknown = responseBody;
      for (const segment of segments) {
        if (typeof current !== 'object' || current === null || !(segment in current)) {
          throw new Error(`quantity extractor "json:${arg}" did not resolve: missing segment "${segment}"`);
        }
        current = (current as Record<string, unknown>)[segment];
      }
      if (typeof current !== 'number' || !Number.isFinite(current) || current < 0) {
        throw new Error(`quantity extractor "json:${arg}" must resolve to a finite non-negative number`);
      }
      return current;
    }

    case 'header': {
      if (arg.length === 0 || !HEADER_NAME.test(arg)) {
        throw new Error(`quantity extractor "header:" requires a valid header name, got "${arg}"`);
      }
      const headerName = arg.toLowerCase();
      const raw = responseHeaders?.[headerName];
      if (raw === undefined) {
        throw new Error(`quantity extractor "header:${arg}" header not present in response`);
      }
      if (!NUMERIC.test(raw.trim())) {
        throw new Error(`quantity extractor "header:${arg}" header value "${raw}" is not numeric`);
      }
      const value = Number(raw.trim());
      if (!Number.isFinite(value) || value < 0) {
        throw new Error(`quantity extractor "header:${arg}" header value must be a finite non-negative number`);
      }
      return value;
    }

    case 'bytes': {
      if (arg !== 'response') {
        throw new Error(`quantity extractor "bytes:" only supports "bytes:response", got "bytes:${arg}"`);
      }
      if (responseBytes === undefined || !Number.isFinite(responseBytes) || responseBytes < 0) {
        throw new Error(`quantity extractor "bytes:response" requires a finite non-negative byte count`);
      }
      return responseBytes;
    }

    default:
      throw new Error(
        `unsupported quantity extractor: "${extractor}" (expected one of constant:N, json:<path>, header:<name>, bytes:response)`,
      );
  }
}
