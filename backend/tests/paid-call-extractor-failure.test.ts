import { Keypair } from '@stellar/stellar-sdk';
import { InMemoryProviderStore } from '../src/v3/provider-store';
import { V3GatewayService, UpstreamCaller } from '../src/v3/gateway-service';
import { UpstreamUnavailableError } from '../src/v3/types';
import { InMemoryMeter } from '../../packages/metering/src/meter';
import { DegradedAdmissionController } from '../../packages/metering/src/degraded-admission';
import { InMemoryDegradedUsageLog } from '../../packages/metering/src/degraded-log';

/**
 * A paid call whose upstream body does not match the route's quantity
 * extractor must not leak the meter reservation or the degraded hold: the
 * agent's cap and the provider's unbilled-exposure ceiling both return to
 * where they were, and nothing is billed.
 */
describe('processPaidCall when the quantity extractor cannot read the upstream body', () => {
  const AGENT = 'agent-extractor';
  const PRICE = 2;
  const MAX_UNITS = 10;
  const UPPER_BOUND = PRICE * MAX_UNITS; // stroops held per call

  beforeEach(() => {
    process.env.ENABLE_TESTNET_ACTIONS = 'true';
    process.env.STELLAR_NETWORK = 'testnet';
  });

  function setup(options: { counterStoreAvailable: boolean; upstreamBody: unknown }) {
    const providers = new InMemoryProviderStore();
    const meter = new InMemoryMeter({ limits: { [AGENT]: UPPER_BOUND } });
    const degraded = new DegradedAdmissionController({
      isCounterStoreAvailable: () => options.counterStoreAvailable,
      log: new InMemoryDegradedUsageLog(),
    });
    const upstream: UpstreamCaller = {
      call: jest.fn().mockResolvedValue({ status: 200, body: options.upstreamBody }),
    };
    const receipts = { issueReceipt: jest.fn() };
    const enforcer = { assertAllowed: jest.fn().mockResolvedValue(undefined) };

    const service = new V3GatewayService(
      providers,
      enforcer as any,
      receipts as any,
      upstream,
      meter,
      degraded,
    );

    const kp = Keypair.random();
    const { provider } = service.registerProvider({
      identity: 'provider-extractor',
      payoutAddress: kp.publicKey(),
      upstreamBaseUrl: 'https://provider.example',
      agreementTerms: 'tos:v1',
      mode: 'staging',
      // Ceiling fits exactly one call, so a leaked hold blocks the next one.
      degradedMode: { failMode: 'fail_open', exposureCeiling: UPPER_BOUND },
    });
    const { challenge } = service.createPayoutChallenge(provider.providerId);
    service.verifyPayoutChallenge(
      provider.providerId,
      Buffer.from(kp.sign(Buffer.from(challenge))).toString('base64'),
    );
    service.registerRoute({
      providerId: provider.providerId,
      pathPattern: '/tokens/*',
      method: 'POST',
      unit: 'token',
      priceStroops: PRICE,
      maxBillableUnits: MAX_UNITS,
      quantityExtractor: 'json:usage.tokens',
    });

    const call = () =>
      service.processPaidCall({
        providerId: provider.providerId,
        method: 'POST',
        path: '/tokens/run',
        body: {},
        query: {},
        agentId: AGENT,
        fxRateQuote: { rate: 1, source: 'none', observedAt: '2026-01-01T00:00:00.000Z' },
        channelId: 'channel-1',
        stateNonce: 1,
      });

    return { service, meter, degraded, receipts, call, providerId: provider.providerId };
  }

  const mismatchedBodies: Array<[string, unknown]> = [
    ['an error body', { error: 'model overloaded' }],
    ['a schema change', { usage: { output_tokens: 7 } }],
    ['a non-object body', 'Internal Server Error'],
  ];

  it.each(mismatchedBodies)('releases the reservation for %s and bills nothing', async (_name, body) => {
    const { meter, receipts, call } = setup({ counterStoreAvailable: true, upstreamBody: body });
    const before = meter.read(AGENT);

    await expect(call()).rejects.toBeInstanceOf(UpstreamUnavailableError);

    const after = meter.read(AGENT);
    expect(after.used).toBe(before.used);
    expect(after.remaining).toBe(before.remaining);
    expect(receipts.issueReceipt).not.toHaveBeenCalled();

    // The limit is exactly one upper bound: if the first hold had leaked, this
    // reservation would be refused.
    expect(() => meter.reserve(AGENT, 'POST:/tokens/*', UPPER_BOUND)).not.toThrow();
  });

  it('rolls back the degraded hold when the counter store is down', async () => {
    const { degraded, call, providerId } = setup({
      counterStoreAvailable: false,
      upstreamBody: { error: 'model overloaded' },
    });

    await expect(call()).rejects.toBeInstanceOf(UpstreamUnavailableError);

    const status = degraded.snapshot().providers.find((p) => p.providerId === providerId);
    expect(status?.exposurePending).toBe(0);
    expect(status?.exposureUsed).toBe(0);
    expect(degraded.readLog()).toHaveLength(0);

    // The ceiling fits exactly one call: a leaked hold would refuse this.
    expect(degraded.admit(providerId, UPPER_BOUND).admitted).toBe(true);
  });
});
