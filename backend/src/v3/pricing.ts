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
