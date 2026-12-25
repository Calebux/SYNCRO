/**
 * Route-pattern grammar for the v3 gateway (issue #1959).
 *
 * Tokens (applied left-to-right, `/`-separated):
 *   *   – exactly one path segment; never matches `/` or an empty string
 *   **  – zero or more segments; must occupy an entire segment slot
 *   anything else – literal match, case-sensitive
 *
 * Query strings are NEVER matched: the path is stripped at the first `?`
 * before any comparison is made.
 *
 * Patterns are compiled once at registration and stored on the route so
 * matching never rebuilds a RegExp on the hot path.
 */

/**
 * A compiled route pattern.  Build it once with `compilePattern`; call
 * `test(path)` on every incoming request.  Keeps the original string for
 * error messages and specificity comparisons.
 */
export class RoutePattern {
  readonly raw: string;
  private readonly regex: RegExp;
  /** Number of `*` tokens (single-segment wildcards). */
  readonly singleWildcards: number;
  /** Number of `**` tokens (multi-segment wildcards). */
  readonly multiWildcards: number;
  /** Number of literal (non-wildcard) segments. */
  readonly literalSegments: number;

  constructor(pattern: string) {
    this.raw = pattern;

    let singleWildcards = 0;
    let multiWildcards = 0;
    let literalSegments = 0;

    // Build a regex from the pattern.  Split on `/`, translate each segment,
    // then join with escaped `/` separators.
    const parts = pattern.split('/');
    const regexParts = parts.map((seg) => {
      if (seg === '**') {
        multiWildcards += 1;
        // Placeholder resolved after joining.
        return '__GLOBSTAR__';
      }
      if (seg === '*') {
        singleWildcards += 1;
        return '[^/]+'; // one non-empty segment, no slashes
      }
      literalSegments += 1;
      return seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); // escape literals
    });

    // Join with literal `/` separators, then resolve the GLOBSTAR placeholder.
    // A GLOBSTAR between two slashes must consume "zero or more /segment" chunks.
    let regexStr = regexParts.join('\\/');

    // Resolve GLOBSTAR positions:
    regexStr = regexStr
      // interior: /…/__GLOBSTAR__/… → matches /a/b prefix up to next literal
      .replace(/\\\/(__GLOBSTAR__)\\\//, '(?:\\/[^/]+)*\\/')
      // trailing: /…/__GLOBSTAR__ at end
      .replace(/\\\/(__GLOBSTAR__)$/, '(?:\\/[^/]+)*')
      // leading: __GLOBSTAR__\/… at start (unusual but handle it)
      .replace(/^(__GLOBSTAR__)\\\//, '(?:[^/]+\\/)*')
      // bare (the whole pattern is **): match everything
      .replace(/^(__GLOBSTAR__)$/, '.*');

    this.regex = new RegExp(`^${regexStr}$`);
    this.singleWildcards = singleWildcards;
    this.multiWildcards = multiWildcards;
    this.literalSegments = literalSegments;
  }

  /**
   * Test whether `requestPath` matches this pattern.  The query string
   * (everything from the first `?`) is stripped before matching.
   */
  test(requestPath: string): boolean {
    const path = requestPath.split('?')[0];
    return this.regex.test(path);
  }
}

/**
 * Compile a path pattern string into a `RoutePattern`.  Throws if the
 * pattern contains a wildcard token that is not an entire segment
 * (e.g. `/v1/pre**` or `/v1/pre*`).
 */
export function compilePattern(pattern: string): RoutePattern {
  const segments = pattern.split('/');
  for (const seg of segments) {
    if (seg.includes('**') && seg !== '**') {
      throw new Error(
        `invalid route pattern "${pattern}": ** must occupy a whole segment, not mixed with literals`,
      );
    }
    if (seg.includes('*') && seg !== '*' && seg !== '**') {
      throw new Error(
        `invalid route pattern "${pattern}": * must occupy a whole segment, not mixed with literals`,
      );
    }
  }
  return new RoutePattern(pattern);
}
