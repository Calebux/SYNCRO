import { describe, it, expect } from 'vitest';
import { InMemoryProviderStore } from '../src/v3/provider-store';
import {
  KEY_PREFIX,
  generateProviderKey,
  parseProviderKey,
  secretMatchesHash,
} from '../src/v3/provider-credentials';

const REGISTRATION = {
  identity: 'provider-secret-test',
  payoutAddress: 'GTESTADDRESS',
  upstreamBaseUrl: 'https://provider.example',
  agreementTerms: 'tos:v1',
  mode: 'staging' as const,
};

describe('provider credential primitives (#1974)', () => {
  it('mints keys with a public prefix and only ever hashes the secret', () => {
    const minted = generateProviderKey();
    expect(minted.key.startsWith(`${KEY_PREFIX}_`)).toBe(true);
    const parsed = parseProviderKey(minted.key);
    expect(parsed).not.toBeNull();
    expect(parsed!.keyId).toBe(minted.key.split('_')[1]);
    // The stored hash is a SHA-256 hex digest, never the secret itself.
    expect(minted.secretHash).toMatch(/^[0-9a-f]{64}$/);
    expect(minted.secretHash).not.toContain(parsed!.secret);
  });

  it('rejects malformed keys instead of comparing them', () => {
    expect(parseProviderKey('')).toBeNull();
    expect(parseProviderKey('nope')).toBeNull();
    expect(parseProviderKey(`${KEY_PREFIX}_onlyid`)).toBeNull();
    expect(parseProviderKey(`${KEY_PREFIX}__`)).toBeNull();
    expect(parseProviderKey(undefined)).toBeNull();
    expect(parseProviderKey(42)).toBeNull();
  });

  it('compares secrets in constant time against the stored hash', () => {
    const { key, secretHash } = generateProviderKey();
    const secret = parseProviderKey(key)!.secret;
    expect(secretMatchesHash(secret, secretHash)).toBe(true);
    // A secret that differs by a single character must not match.
    const tampered = secret.slice(0, -1) + (secret.endsWith('A') ? 'B' : 'A');
    expect(secretMatchesHash(tampered, secretHash)).toBe(false);
    // A malformed stored hash can never throw and never matches.
    expect(secretMatchesHash(secret, 'not-hex')).toBe(false);
    expect(secretMatchesHash(secret, '')).toBe(false);
  });
});

describe('InMemoryProviderStore secret handling (#1974)', () => {
  it('stores no plaintext secret at rest', () => {
    const store = new InMemoryProviderStore();
    const { provider, secret } = store.registerProvider(REGISTRATION);

    const stored = store.getProvider(provider.providerId)!;
    expect(stored.secretCredentials).toHaveLength(1);
    const credential = stored.secretCredentials[0];
    // Only a hash is kept, never the issued key or its secret portion.
    expect(credential.secretHash).toMatch(/^[0-9a-f]{64}$/);
    expect(credential.secretHash).not.toBe(secret);
    const serialized = JSON.stringify(stored);
    expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain(parseProviderKey(secret)!.secret);
    // The public lookup id is fine to retain.
    expect(credential.keyId).toBe(parseProviderKey(secret)!.keyId);
    expect(credential.expiresAt).toBeNull();
  });

  it('authenticates the issued key via an indexed lookup and rejects wrong keys', () => {
    const store = new InMemoryProviderStore();
    const { provider, secret } = store.registerProvider(REGISTRATION);

    expect(store.getProviderBySecret(secret)?.providerId).toBe(provider.providerId);
    expect(store.getProviderBySecret('provk_unknownid_deadbeef')).toBeNull();
    expect(store.getProviderBySecret('')).toBeNull();
    // Right public prefix, wrong secret — exercises the hash comparison path.
    const parsed = parseProviderKey(secret)!;
    const forged = `${KEY_PREFIX}_${parsed.keyId}_${parsed.secret.slice(0, -1)}X`;
    expect(store.getProviderBySecret(forged)).toBeNull();
  });

  it('keeps a rotated-out key valid during the grace window, then retires it', () => {
    let now = 1_000_000_000_000;
    const store = new InMemoryProviderStore(undefined, () => now);
    const { provider, secret: oldKey } = store.registerProvider(REGISTRATION);
    const graceMs = 60_000;

    const { secret: newKey } = store.rotateProviderSecret(provider.providerId, graceMs);
    expect(newKey).not.toBe(oldKey);

    // Immediately after rotation both keys authenticate.
    expect(store.getProviderBySecret(newKey)?.providerId).toBe(provider.providerId);
    expect(store.getProviderBySecret(oldKey)?.providerId).toBe(provider.providerId);

    // Still inside the grace window: the old key keeps working.
    now += graceMs - 1;
    expect(store.getProviderBySecret(oldKey)?.providerId).toBe(provider.providerId);

    // Grace has elapsed: the old key is refused, the new key still works.
    now += 1;
    expect(store.getProviderBySecret(oldKey)).toBeNull();
    expect(store.getProviderBySecret(newKey)?.providerId).toBe(provider.providerId);
  });

  it('prunes the expired credential so nothing stale lingers at rest', () => {
    let now = 2_000_000_000_000;
    const store = new InMemoryProviderStore(undefined, () => now);
    const { provider, secret: oldKey } = store.registerProvider(REGISTRATION);
    const oldKeyId = parseProviderKey(oldKey)!.keyId;

    store.rotateProviderSecret(provider.providerId, 60_000);
    now += 60_000;
    // A second rotation after expiry triggers pruning of the stale credential.
    const { secret: newerKey } = store.rotateProviderSecret(provider.providerId, 60_000);

    const stored = store.getProvider(provider.providerId)!;
    expect(stored.secretCredentials.some((c) => c.keyId === oldKeyId)).toBe(false);
    expect(store.getProviderBySecret(oldKey)).toBeNull();
    expect(store.getProviderBySecret(newerKey)?.providerId).toBe(provider.providerId);
  });

  it('refuses to rotate a secret for an unknown provider', () => {
    const store = new InMemoryProviderStore();
    expect(() => store.rotateProviderSecret('does-not-exist')).toThrow(/provider not found/);
  });
});
