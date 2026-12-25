# V3 Route Pattern Grammar

> **Status:** implemented in `backend/src/v3/provider-store.ts` (issue #1959).

Patterns are compiled once when a route is registered (or revised) and stored on
the `RegisteredRoute` object as `compiledPattern`.  Matching on the hot path
never rebuilds a `RegExp`.

---

## Tokens

| Token | Meaning | Crosses `/`? |
|-------|---------|--------------|
| `*`   | Exactly one path segment — any non-empty string that contains no `/` | No |
| `**`  | Zero or more complete segments | Yes |
| _(anything else)_ | Literal match, **case-sensitive** | — |

### Rules

1. `*` and `**` must each occupy an **entire segment**.  Mixing wildcards with
   literals in the same segment (`pre*`, `**suffix`) is rejected at compile
   time with an `invalid route pattern` error.
2. Query strings (`?…`) are **stripped before matching**.  A pattern can never
   match against query-string content.

---

## Examples

| Pattern | Matches | Does NOT match |
|---------|---------|----------------|
| `/v1/chat` | `/v1/chat` | `/v1/chat2`, `/v1/other` |
| `/v1/*` | `/v1/chat`, `/v1/billing` | `/v1/a/b`, `/v1/` |
| `/v1/*/summary` | `/v1/chat/summary`, `/v1/x/summary` | `/v1/a/b/summary` |
| `/v1/**` | `/v1`, `/v1/chat`, `/v1/a/b/c` | `/v2/chat` |
| `/v1/**/end` | `/v1/end`, `/v1/a/end`, `/v1/a/b/end` | `/v1/a/b` |

Query-string examples:

| Pattern | Path | Matches? |
|---------|------|----------|
| `/v1/chat` | `/v1/chat?x=1` | ✅ |
| `/v1/*` | `/v1/chat?foo=bar` | ✅ |
| `/v1/chat` | `/v1/other?x=chat` | ❌ |

---

## Specificity order

When more than one registered route matches an incoming request, the **most
specific** pattern wins.  Specificity is determined by comparing
`/`-separated segments left to right:

1. **At the first differing segment**, rank is: `literal > * > **`.
2. When all shared segments are equal, the **longer** pattern (more segments)
   wins.
3. **Lexicographic order** on the full pattern string is the final
   deterministic tie-break.  Two identical patterns cannot coexist — route
   registration rejects duplicates.

### Specificity examples

| Registered patterns | Request path | Winner |
|---------------------|--------------|--------|
| `/v1/chat`, `/v1/*` | `/v1/chat` | `/v1/chat` |
| `/v1/chat`, `/v1/*` | `/v1/billing` | `/v1/*` |
| `/v1/*`, `/v1/**` | `/v1/x` | `/v1/*` |
| `/v1/*`, `/v1/**` | `/v1/x/y/z` | `/v1/**` |
| `/v1/chat/*`, `/v1/*/summary` | `/v1/chat/summary` | `/v1/chat/*` (literal `chat` at segment 1 beats `*`) |
| `/v1/chat`, `/v1/*`, `/v1/**` | `/v1/chat` | `/v1/chat` |
| `/v1/chat`, `/v1/*`, `/v1/**` | `/v1/other` | `/v1/*` |
| `/v1/chat`, `/v1/*`, `/v1/**` | `/v1/a/b/c` | `/v1/**` |

---

## Implementation notes

- `compilePattern(pattern: string): RoutePattern` — exported from
  `provider-store.ts`.  Validates the pattern and builds a `RoutePattern`
  whose `RegExp` is never rebuilt.
- `RoutePattern.test(requestPath: string): boolean` — strips the query string
  then tests the pre-built regex.
- `RegisteredRoute.compiledPattern` holds the matcher.  It is **not**
  serialised to JSON (it is a live object, not a plain value).
- `compareSpecificity(a, b)` — internal sort comparator; uses `segRank` to
  assign 0 (literal), 1 (`*`), 2 (`**`) per segment.
