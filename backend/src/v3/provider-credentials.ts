import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * Provider authentication keys (#1974).
 *
 * A provider key has the shape `provk_<keyId>_<secret>`:
 *
 *   - `keyId` is a short, **public** high-entropy id. It is stored in the clear
 *     and used as an index so a presented key resolves to one credential
 *     without scanning every provider.
 *   - `secret` is the high-entropy part that proves possession. Only its
 *     SHA-256 hash is ever stored; the plaintext is shown to the provider
 *     exactly once (at registration or rotation) and never persisted.
 *
 * Verification hashes the presented secret and compares digests with
 * `crypto.timingSafeEqual`, so a wrong key cannot be recovered byte-by-byte
 * from response timing.
 */

/**
 * Public, fixed prefix so a key is recognisable and parseable. The parts are
 * hex-encoded (not base64url) precisely so `_` stays a safe delimiter.
 */
export const KEY_PREFIX = 'provk';

/** Bytes of entropy for the public lookup id (18 hex chars). */
const KEY_ID_BYTES = 9;

/** Bytes of entropy for the secret (256-bit, 64 hex chars). */
const SECRET_BYTES = 32;

export interface GeneratedProviderKey {
  /** Full key string, handed to the provider exactly once. */
  key: string;
  /** Public lookup id embedded in the key. */
  keyId: string;
  /** SHA-256 hex digest of the secret portion — safe to store. */
  secretHash: string;
}

export interface ParsedProviderKey {
  keyId: string;
  secret: string;
}

/** SHA-256 hex digest of a secret. */
export function hashSecret(secret: string): string {
  return createHash('sha256').update(secret, 'utf8').digest('hex');
}

/** Mint a fresh provider key. The plaintext lives only in the return value. */
export function generateProviderKey(): GeneratedProviderKey {
  const keyId = randomBytes(KEY_ID_BYTES).toString('hex');
  const secret = randomBytes(SECRET_BYTES).toString('hex');
  const key = `${KEY_PREFIX}_${keyId}_${secret}`;
  return { key, keyId, secretHash: hashSecret(secret) };
}

/**
 * Split a presented key into its public id and secret. Returns `null` for
 * anything that is not a well-formed `provk_<keyId>_<secret>` string, so a
 * malformed header never reaches the comparison path.
 */
export function parseProviderKey(key: unknown): ParsedProviderKey | null {
  if (typeof key !== 'string') return null;
  const parts = key.split('_');
  if (parts.length !== 3) return null;
  const [prefix, keyId, secret] = parts;
  if (prefix !== KEY_PREFIX || keyId.length === 0 || secret.length === 0) return null;
  return { keyId, secret };
}

/**
 * Constant-time check that a presented secret matches a stored hash.
 *
 * Both sides are reduced to a fixed-length SHA-256 digest before the compare,
 * so the comparison time does not depend on the secret's contents or length,
 * and a mismatched stored hash can never throw.
 */
export function secretMatchesHash(secret: string, storedHashHex: string): boolean {
  const presented = createHash('sha256').update(secret, 'utf8').digest();
  let stored: Buffer;
  try {
    stored = Buffer.from(storedHashHex, 'hex');
  } catch {
    return false;
  }
  if (stored.length !== presented.length) return false;
  return timingSafeEqual(presented, stored);
}
