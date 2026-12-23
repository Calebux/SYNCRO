/**
 * Boundaries for the payout address change cooling-off window (issue #1971).
 *
 * The window is a server-side setting: callers can never choose it, so a
 * stolen provider key cannot collapse the safety delay introduced for #1610.
 * Only an audited operator override may shorten it, and never below the floor.
 */

/** Default cooling-off window: 24 hours. */
export const DEFAULT_PAYOUT_COOLING_OFF_MS = 86_400_000;

/** Hard floor for the cooling-off window: 1 hour. Enforced at boot and on every override. */
export const MIN_PAYOUT_COOLING_OFF_MS = 3_600_000;

/**
 * Resolve the server-side cooling-off window from configuration.
 *
 * `PAYOUT_CHANGE_COOLING_OFF_MS` is declared in `config/env.ts` so the value is
 * validated and floored at boot; this resolver re-applies the floor so a value
 * that never passed boot validation (e.g. in tests) still cannot collapse the
 * delay. Callers never supply this number.
 */
export function resolvePayoutCoolingOffMs(
  raw: string | undefined = process.env.PAYOUT_CHANGE_COOLING_OFF_MS,
): number {
  const parsed = raw === undefined || raw.trim() === '' ? DEFAULT_PAYOUT_COOLING_OFF_MS : Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return DEFAULT_PAYOUT_COOLING_OFF_MS;
  }
  return Math.max(parsed, MIN_PAYOUT_COOLING_OFF_MS);
}
