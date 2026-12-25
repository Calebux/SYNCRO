/**
 * Table-driven tests for the v3 route-pattern grammar and specificity order
 * (issues #1698 and #1959).
 *
 * Grammar summary
 * ───────────────
 *  *   – exactly one path segment; never crosses a '/'
 *  **  – zero or more segments; must occupy an entire segment slot
 *  anything else – literal, case-sensitive
 *  query strings are stripped before matching
 *
 * Specificity order (most → least specific)
 *  1. At the first differing segment: literal > * > **
 *  2. When all shared segments agree, the longer pattern wins.
 *  3. Lexicographic order breaks remaining ties.
 */

import { compilePattern, RoutePattern } from '../src/v3/route-pattern';
import { InMemoryProviderStore } from '../src/v3/provider-store';
import { describe, it, expect } from 'vitest';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function register(
  store: InMemoryProviderStore,
  providerId: string,
  pathPattern: string,
  method = 'POST',
) {
  return store.registerRoute({
    providerId,
    pathPattern,
    method,
    unit: 'calls',
    priceStroops: 1,
    quantityExtractor: 'constant:1',
  });
}

// ---------------------------------------------------------------------------
// 1. Grammar: single-segment wildcard  *
// ---------------------------------------------------------------------------

describe('grammar: single-segment wildcard (*)', () => {
  const cases: Array<{ pattern: string; path: string; matches: boolean }> = [
    // basic segment match
    { pattern: '/v1/*',          path: '/v1/chat',           matches: true  },
    { pattern: '/v1/*',          path: '/v1/billing',        matches: true  },
    // must match exactly one segment — not zero
    { pattern: '/v1/*',          path: '/v1/',               matches: false },
    // must NOT cross a slash
    { pattern: '/v1/*',          path: '/v1/a/b',            matches: false },
    { pattern: '/v1/*',          path: '/v1/a/b/c',          matches: false },
    // mid-pattern wildcard
    { pattern: '/v1/*/summary',  path: '/v1/chat/summary',   matches: true  },
    { pattern: '/v1/*/summary',  path: '/v1/x/summary',      matches: true  },
    { pattern: '/v1/*/summary',  path: '/v1/a/b/summary',    matches: false },
    // exact literal is NOT matched by *
    { pattern: '/v1/chat',       path: '/v1/chat',           matches: true  },
    { pattern: '/v1/chat',       path: '/v1/chat2',          matches: false },
  ];

  it.each(cases)('$pattern vs $path → $matches', ({ pattern, path, matches }) => {
    expect(compilePattern(pattern).test(path)).toBe(matches);
  });
});

// ---------------------------------------------------------------------------
// 2. Grammar: multi-segment wildcard  **
// ---------------------------------------------------------------------------

describe('grammar: multi-segment wildcard (**)', () => {
  const cases: Array<{ pattern: string; path: string; matches: boolean }> = [
    // zero extra segments
    { pattern: '/v1/**',         path: '/v1',                matches: true  },
    // one segment
    { pattern: '/v1/**',         path: '/v1/chat',           matches: true  },
    // multiple segments
    { pattern: '/v1/**',         path: '/v1/a/b/c',          matches: true  },
    // different prefix is not matched
    { pattern: '/v1/**',         path: '/v2/chat',           matches: false },
    // ** in the middle
    { pattern: '/v1/**/end',     path: '/v1/end',            matches: true  },
    { pattern: '/v1/**/end',     path: '/v1/a/end',          matches: true  },
    { pattern: '/v1/**/end',     path: '/v1/a/b/end',        matches: true  },
    { pattern: '/v1/**/end',     path: '/v1/a/b',            matches: false },
  ];

  it.each(cases)('$pattern vs $path → $matches', ({ pattern, path, matches }) => {
    expect(compilePattern(pattern).test(path)).toBe(matches);
  });
});

// ---------------------------------------------------------------------------
// 3. Grammar: query strings are never matched
// ---------------------------------------------------------------------------

describe('grammar: query strings are stripped', () => {
  const cases: Array<{ pattern: string; path: string; matches: boolean }> = [
    { pattern: '/v1/chat',  path: '/v1/chat?x=1',          matches: true  },
    { pattern: '/v1/chat',  path: '/v1/chat?x=1&y=2',      matches: true  },
    { pattern: '/v1/*',     path: '/v1/chat?foo=bar',       matches: true  },
    // wildcard should not match into the query string
    { pattern: '/v1/*',     path: '/v1/a?x=/extra',        matches: true  },
    // path without the query would not match
    { pattern: '/v1/chat',  path: '/v1/other?x=chat',      matches: false },
  ];

  it.each(cases)('$pattern vs "$path" → $matches', ({ pattern, path, matches }) => {
    expect(compilePattern(pattern).test(path)).toBe(matches);
  });
});

// ---------------------------------------------------------------------------
// 4. Grammar: invalid patterns are rejected at compile time
// ---------------------------------------------------------------------------

describe('grammar: invalid patterns are rejected', () => {
  it('rejects ** mixed with literals in a segment', () => {
    expect(() => compilePattern('/v1/pre**')).toThrow(/invalid route pattern/);
  });

  it('rejects * mixed with literals in a segment', () => {
    expect(() => compilePattern('/v1/pre*')).toThrow(/invalid route pattern/);
  });
});

// ---------------------------------------------------------------------------
// 5. Specificity: literal > * > **
// ---------------------------------------------------------------------------

describe('specificity: exact > * > **', () => {
  it('prefers the exact pattern over * regardless of registration order', () => {
    const store = new InMemoryProviderStore();
    register(store, 'p1', '/v1/*');
    register(store, 'p1', '/v1/chat');

    expect(store.findRoute('p1', 'POST', '/v1/chat')?.pathPattern).toBe('/v1/chat');
    expect(store.findRoute('p1', 'POST', '/v1/other')?.pathPattern).toBe('/v1/*');
  });

  it('prefers * over ** at the same segment position', () => {
    const store = new InMemoryProviderStore();
    register(store, 'p1', '/v1/**');
    register(store, 'p1', '/v1/*');

    // /v1/x matches both; * wins
    expect(store.findRoute('p1', 'POST', '/v1/x')?.pathPattern).toBe('/v1/*');
    // /v1/x/y only matches **
    expect(store.findRoute('p1', 'POST', '/v1/x/y')?.pathPattern).toBe('/v1/**');
  });

  it('prefers literal > * at the first differing segment', () => {
    const store = new InMemoryProviderStore();
    register(store, 'p1', '/v1/*/summary');
    register(store, 'p1', '/v1/chat/*');

    // /v1/chat/summary matches both; first segment: 'chat' (literal) beats '*' → /v1/chat/* wins
    expect(store.findRoute('p1', 'POST', '/v1/chat/summary')?.pathPattern).toBe('/v1/chat/*');
    // /v1/billing/summary only matches the first pattern
    expect(store.findRoute('p1', 'POST', '/v1/billing/summary')?.pathPattern).toBe('/v1/*/summary');
  });
});

// ---------------------------------------------------------------------------
// 6. Specificity: longer pattern wins when shared segments agree
// ---------------------------------------------------------------------------

describe('specificity: longer pattern wins when shared segments match', () => {
  it('prefers /v1/chat/completions over /v1/chat/* for a 3-segment path', () => {
    const store = new InMemoryProviderStore();
    register(store, 'p1', '/v1/chat/*');
    register(store, 'p1', '/v1/chat/completions');

    expect(store.findRoute('p1', 'POST', '/v1/chat/completions')?.pathPattern).toBe(
      '/v1/chat/completions',
    );
  });

  it('prefers fewer wildcards, then longer literals', () => {
    const store = new InMemoryProviderStore();
    register(store, 'p1', '/v1/*/summary');
    register(store, 'p1', '/v1/chat/*');

    const match = store.findRoute('p1', 'post', '/v1/chat/summary');
    // Both patterns have one wildcard; '/v1/chat/*' has more literal characters
    // at segment [1] ("chat" beats "*").
    expect(match?.pathPattern).toBe('/v1/chat/*');
    expect(store.findRoute('p1', 'POST', '/v1/billing/summary')?.pathPattern).toBe('/v1/*/summary');
  });
});

// ---------------------------------------------------------------------------
// 7. Specificity: ** loses to * which loses to literal in tie-breaks
// ---------------------------------------------------------------------------

describe('specificity: ** vs * vs literal tie-break', () => {
  it('literal > * > ** at the same segment depth', () => {
    const store = new InMemoryProviderStore();
    register(store, 'p1', '/v1/**');
    register(store, 'p1', '/v1/*');
    register(store, 'p1', '/v1/chat');

    expect(store.findRoute('p1', 'POST', '/v1/chat')?.pathPattern).toBe('/v1/chat');
    expect(store.findRoute('p1', 'POST', '/v1/other')?.pathPattern).toBe('/v1/*');
    expect(store.findRoute('p1', 'POST', '/v1/a/b/c')?.pathPattern).toBe('/v1/**');
  });
});

// ---------------------------------------------------------------------------
// 8. Store integration: duplicates, revise, dry-run
// ---------------------------------------------------------------------------

describe('store integration', () => {
  it('rejects exact duplicate registration', () => {
    const store = new InMemoryProviderStore();
    register(store, 'p1', '/v1/chat');
    expect(() => register(store, 'p1', '/v1/chat')).toThrow('route already registered for provider');
    // Same pattern under a different method is a different route.
    expect(() => register(store, 'p1', '/v1/chat', 'GET')).not.toThrow();
  });

  it('rejects revising a route into a duplicate', () => {
    const store = new InMemoryProviderStore();
    register(store, 'p1', '/v1/chat');
    const other = register(store, 'p1', '/v1/other');
    expect(() =>
      store.reviseRoute('p1', other.routeId, { pathPattern: '/v1/chat' }),
    ).toThrow('route already registered for provider');
  });

  it('dry-run shows the winning route and price without serving', () => {
    const store = new InMemoryProviderStore();
    register(store, 'p1', '/v1/*');
    register(store, 'p1', '/v1/chat');

    const hit = store.dryRunRoute('p1', 'POST', '/v1/chat');
    expect(hit?.route.pathPattern).toBe('/v1/chat');
    expect(hit?.route.priceStroops).toBe(1);
    expect(hit?.applicableVersion).not.toBeNull();

    expect(store.dryRunRoute('p1', 'POST', '/nope')).toBeNull();
  });

  it('method matching is case-insensitive', () => {
    const store = new InMemoryProviderStore();
    register(store, 'p1', '/v1/chat', 'POST');
    expect(store.findRoute('p1', 'post', '/v1/chat')?.pathPattern).toBe('/v1/chat');
    expect(store.findRoute('p1', 'POST', '/v1/chat')?.pathPattern).toBe('/v1/chat');
  });

  it('never matches a path from a different provider', () => {
    const store = new InMemoryProviderStore();
    register(store, 'p1', '/v1/chat');
    expect(store.findRoute('p2', 'POST', '/v1/chat')).toBeNull();
  });

  it('compiledPattern is set once at registration and reused on revision', () => {
    const store = new InMemoryProviderStore();
    const route = register(store, 'p1', '/v1/*');
    expect(route.compiledPattern).toBeInstanceOf(RoutePattern);
    // After revision to a new pattern the compiledPattern is updated.
    const { route: revised } = store.reviseRoute('p1', route.routeId, {
      pathPattern: '/v1/chat/*',
    });
    expect(revised.compiledPattern.raw).toBe('/v1/chat/*');
  });
});
