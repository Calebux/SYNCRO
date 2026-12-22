import {
  AGENT_REGISTRY_CACHE_TTL_MS,
  OnChainAgentRegistryReader,
} from '../src/v3/gateway-service';

describe('OnChainAgentRegistryReader cache', () => {
  it('refreshes authorization when the 30-second revocation window expires', async () => {
expect(AGENT_REGISTRY_CACHE_TTL_MS).toBe(30_000);
    let now = 0;
    let authorized = true;

    const client = {
      hasScope: jest.fn().mockResolvedValue(true),
      isAuthorized: jest.fn(async () => authorized),
    };

    const reader = new OnChainAgentRegistryReader(client, {
      now: () => now,
    });

    const initialGrant = await reader.getGrant('agent-1');
    expect(client.isAuthorized).toHaveBeenCalledTimes(1);

    authorized = false;
    now = AGENT_REGISTRY_CACHE_TTL_MS - 1;

    const cachedGrant = await reader.getGrant('agent-1');
    expect(cachedGrant).toBe(initialGrant);
    expect(client.isAuthorized).toHaveBeenCalledTimes(1);

    now = AGENT_REGISTRY_CACHE_TTL_MS;

    const refreshedGrant = await reader.getGrant('agent-1');
    expect(refreshedGrant).not.toBe(initialGrant);
    expect((refreshedGrant as any).authorized).toBe(false);
    expect(client.isAuthorized).toHaveBeenCalledTimes(2);
  });

  it('immediately refreshes a grant after invalidation', async () => {
    let authorized = true;

    const client = {
      hasScope: jest.fn().mockResolvedValue(true),
      isAuthorized: jest.fn(async () => authorized),
    };

    const reader = new OnChainAgentRegistryReader(client);

    await reader.getGrant('agent-1');
    authorized = false;
    reader.invalidate('agent-1');

    const refreshedGrant = await reader.getGrant('agent-1');

    expect((refreshedGrant as any).authorized).toBe(false);
    expect(client.isAuthorized).toHaveBeenCalledTimes(2);
  });
});
