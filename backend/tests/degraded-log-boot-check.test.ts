/**
 * Tests for the production boot check: METER_DEGRADED_LOG_BACKEND=file
 * without a durable path must fail fast in production (Issue #1964).
 *
 * We test the validation logic directly by isolating the relevant portion of
 * the check without loading the full env module (which requires winston, zod,
 * supabase, etc. from the workspace).
 */

// ---------------------------------------------------------------------------
// Extract and test the boot check logic in isolation
// ---------------------------------------------------------------------------

/**
 * This mirrors the logic in validateEnv() exactly.
 * Kept in sync manually — if the check in env.ts changes, update this too.
 */
function checkDegradedLogBackend(
  nodeEnv: string,
  backend: string | undefined,
  path: string | undefined,
  cwd: string,
): string | null {
  if (nodeEnv !== 'production') return null;
  if ((backend ?? 'postgres') !== 'file') return null;

  const isDefaultPath =
    !path ||
    path.startsWith(cwd) ||
    path === 'data/metering/degraded-usage.jsonl';

  if (isDefaultPath) {
    return (
      'METER_DEGRADED_LOG_BACKEND=file requires METER_DEGRADED_LOG_PATH to point at a ' +
      'mounted persistent volume (not the default path under process.cwd()). ' +
      'Use METER_DEGRADED_LOG_BACKEND=postgres to write to the shared Postgres table instead.'
    );
  }

  return null;
}

describe('production boot check — METER_DEGRADED_LOG_BACKEND (Issue #1964)', () => {
  const cwd = process.cwd();

  it('passes when METER_DEGRADED_LOG_BACKEND=postgres', () => {
    expect(checkDegradedLogBackend('production', 'postgres', undefined, cwd)).toBeNull();
  });

  it('passes when METER_DEGRADED_LOG_BACKEND is unset (defaults to postgres)', () => {
    expect(checkDegradedLogBackend('production', undefined, undefined, cwd)).toBeNull();
  });

  it('passes in development even with file backend and no path', () => {
    expect(checkDegradedLogBackend('development', 'file', undefined, cwd)).toBeNull();
  });

  it('fails in production with file backend and no explicit path', () => {
    const err = checkDegradedLogBackend('production', 'file', undefined, cwd);
    expect(err).not.toBeNull();
    expect(err).toMatch(/postgres/i);
    expect(err).toMatch(/persistent volume/i);
  });

  it('fails in production with file backend and a path under process.cwd()', () => {
    const err = checkDegradedLogBackend('production', 'file', `${cwd}/data/metering/degraded-usage.jsonl`, cwd);
    expect(err).not.toBeNull();
  });

  it('fails in production with the literal default relative path', () => {
    const err = checkDegradedLogBackend('production', 'file', 'data/metering/degraded-usage.jsonl', cwd);
    expect(err).not.toBeNull();
  });

  it('passes in production with file backend pointing at a mounted volume', () => {
    const err = checkDegradedLogBackend('production', 'file', '/mnt/data/metering/degraded-usage.jsonl', cwd);
    expect(err).toBeNull();
  });

  it('passes with an absolute Windows-style volume path', () => {
    // On Windows containers, volumes may be under C:\mnt\ rather than /mnt/
    const winCwd = 'C:\\app';
    const err = checkDegradedLogBackend('production', 'file', 'D:\\mnt\\degraded.jsonl', winCwd);
    expect(err).toBeNull();
  });

  it('error message names the postgres alternative', () => {
    const err = checkDegradedLogBackend('production', 'file', undefined, cwd);
    expect(err).toMatch(/METER_DEGRADED_LOG_BACKEND=postgres/);
  });
});
