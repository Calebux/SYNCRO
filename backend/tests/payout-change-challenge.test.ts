import { randomUUID } from 'node:crypto';
import { Keypair } from '@stellar/stellar-sdk';
import { InMemoryProviderStore } from '../src/v3/provider-store';

/**
 * A pending payout change must be backed by a one-time challenge that was
 * issued for this provider and this new address, and signed by the new
 * address's key. A session token alone must not be able to redirect payouts.
 */
describe('payout-change challenges', () => {
  function setup() {
    const store = new InMemoryProviderStore();
    const current = Keypair.random();
    const { provider } = store.registerProvider({
      identity: 'provider-payout',
      payoutAddress: current.publicKey(),
      upstreamBaseUrl: 'https://provider.example',
      agreementTerms: 'tos:v1',
      mode: 'staging',
    });
    // The current address is already verified; only the change is under test.
    store.getProvider(provider.providerId)!.payoutVerified = true;
    return { store, providerId: provider.providerId };
  }

  function sign(kp: Keypair, text: string): string {
    return Buffer.from(kp.sign(Buffer.from(text))).toString('base64');
  }

  function requestChange(store: InMemoryProviderStore, providerId: string, newAddress: string, challengeId: string) {
    return store.createPendingPayoutChange({
      providerId,
      newAddress,
      challengeId,
      requestedBy: 'test',
      coolingOffMs: 86_400_000,
    });
  }

  it('rejects a random UUID that was never issued', () => {
    const { store, providerId } = setup();
    expect(() => requestChange(store, providerId, Keypair.random().publicKey(), randomUUID())).toThrow(
      'payout change challenge not found',
    );
  });

  it('succeeds with a challenge signed by the new address', () => {
    const { store, providerId } = setup();
    const next = Keypair.random();
    const { challengeId, challenge } = store.issuePayoutChangeChallenge(providerId, next.publicKey());
    store.verifyPayoutChangeChallenge(providerId, challengeId, sign(next, challenge));

    const change = requestChange(store, providerId, next.publicKey(), challengeId);
    expect(change).toMatchObject({ newAddress: next.publicKey(), challengeId, status: 'pending' });
  });

  it('rejects a challenge that was issued but never signed', () => {
    const { store, providerId } = setup();
    const next = Keypair.random();
    const { challengeId } = store.issuePayoutChangeChallenge(providerId, next.publicKey());
    expect(() => requestChange(store, providerId, next.publicKey(), challengeId)).toThrow(
      'payout change challenge has not been signed by the new address',
    );
  });

  it('rejects a signature from any key other than the new address', () => {
    const { store, providerId } = setup();
    const next = Keypair.random();
    const attacker = Keypair.random();
    const { challengeId, challenge } = store.issuePayoutChangeChallenge(providerId, next.publicKey());
    expect(() => store.verifyPayoutChangeChallenge(providerId, challengeId, sign(attacker, challenge))).toThrow(
      'invalid payout change signature',
    );
    expect(() => requestChange(store, providerId, next.publicKey(), challengeId)).toThrow(
      'payout change challenge has not been signed by the new address',
    );
  });

  it('rejects a replayed challenge id', () => {
    const { store, providerId } = setup();
    const next = Keypair.random();
    const { challengeId, challenge } = store.issuePayoutChangeChallenge(providerId, next.publicKey());
    store.verifyPayoutChangeChallenge(providerId, challengeId, sign(next, challenge));
    const first = requestChange(store, providerId, next.publicKey(), challengeId);
    store.cancelPendingPayoutChange({ providerId, changeId: first.changeId, requestedBy: 'test' });

    expect(() => requestChange(store, providerId, next.publicKey(), challengeId)).toThrow(
      'payout change challenge has already been used',
    );
  });

  it('rejects a challenge used for a different address than it was issued for', () => {
    const { store, providerId } = setup();
    const next = Keypair.random();
    const { challengeId, challenge } = store.issuePayoutChangeChallenge(providerId, next.publicKey());
    store.verifyPayoutChangeChallenge(providerId, challengeId, sign(next, challenge));

    expect(() => requestChange(store, providerId, Keypair.random().publicKey(), challengeId)).toThrow(
      'payout change challenge was issued for a different address',
    );
  });

  it('rejects an expired challenge', () => {
    const { store, providerId } = setup();
    const next = Keypair.random();
    const { challengeId, challenge } = store.issuePayoutChangeChallenge(providerId, next.publicKey(), -1);

    expect(() => store.verifyPayoutChangeChallenge(providerId, challengeId, sign(next, challenge))).toThrow(
      'payout change challenge has expired',
    );
    expect(() => requestChange(store, providerId, next.publicKey(), challengeId)).toThrow(
      'payout change challenge has expired',
    );
  });

  it("rejects another provider's challenge as unknown", () => {
    const { store, providerId } = setup();
    const next = Keypair.random();
    const { provider: sameStoreOther } = store.registerProvider({
      identity: 'provider-other',
      payoutAddress: Keypair.random().publicKey(),
      upstreamBaseUrl: 'https://other.example',
      agreementTerms: 'tos:v1',
      mode: 'staging',
    });
    store.getProvider(sameStoreOther.providerId)!.payoutVerified = true;
    const issued = store.issuePayoutChangeChallenge(sameStoreOther.providerId, next.publicKey());
    store.verifyPayoutChangeChallenge(sameStoreOther.providerId, issued.challengeId, sign(next, issued.challenge));

    expect(() => requestChange(store, providerId, next.publicKey(), issued.challengeId)).toThrow(
      'payout change challenge not found',
    );
  });
});
