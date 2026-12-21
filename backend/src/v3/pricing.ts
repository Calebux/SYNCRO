export const ROUTE_UNITS = ['call', 'token', 'byte', 'second'] as const;

export type RouteUnit = (typeof ROUTE_UNITS)[number];

export function assertPositiveSafeInteger(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive safe integer`);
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

export function calculateChargeStroops(priceStroops: number, units: number): number {
  assertPositiveSafeInteger(priceStroops, 'priceStroops');
  assertPositiveSafeInteger(units, 'units');
  const amount = priceStroops * units;
  if (!Number.isSafeInteger(amount)) {
    throw new RangeError('charge exceeds the maximum safe integer stroops');
  }
  return amount;
}

/** Parsed form of a valid `quantityExtractor` value. */
export type ParsedExtractor =
  | { kind: 'constant' }
  | { kind: 'jsonpath'; segments: string[] };

/**
 * Parse and validate a `quantityExtractor` string against the closed grammar
 * defined in #1615.
 *
 * Valid forms:
 *   - `constant:1`
 *   - `$.field` or `$.field.nested` — dot-notation JSONPath, segments must
 *     start with a letter or underscore and contain only letters, digits, and
 *     underscores.
 *
 * Throws a descriptive `Error` for anything outside that grammar so the error
 * can be surfaced at route registration (HTTP 400) rather than on the first
 * paid call (#1951).
 */
export function parseQuantityExtractor(extractor: string): ParsedExtractor {
  if (extractor === 'constant:1') {
    return { kind: 'constant' };
  }

  const match = extractor.match(
    /^\$\.([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*)$/,
  );
  if (!match) {
    throw new Error(
      `invalid quantityExtractor "${extractor}": must be "constant:1" or a dot-notation JSONPath like "$.usage.tokens"`,
    );
  }

  return { kind: 'jsonpath', segments: match[1].split('.') };
}

export function extractMeasuredQuantity(extractor: string, responseBody: unknown): number {
  const parsed = parseQuantityExtractor(extractor);

  if (parsed.kind === 'constant') return 1;

  if (typeof responseBody !== 'object' || responseBody === null) {
    throw new Error(`quantity extractor did not resolve: ${extractor}`);
  }

  let value: unknown = responseBody;
  for (const segment of parsed.segments) {
    if (typeof value !== 'object' || value === null || !(segment in value)) {
      throw new Error(`quantity extractor did not resolve: ${extractor}`);
    }
    value = (value as Record<string, unknown>)[segment];
  }
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new Error(`quantity extractor must resolve to a finite non-negative number: ${extractor}`);
  }
  return value;
}
