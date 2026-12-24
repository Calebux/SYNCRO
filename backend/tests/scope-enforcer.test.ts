import { ScopeEnforcer } from '../src/v3/scope-enforcer';
import { GrantNotFoundError, ScopeRejectionError } from '../src/v3/types';
import { OnChainAgentRegistryReader } from '../src/v3/onchain-agent-registry-reader';
import { toPublicGatewayError } from '../src/errors/gateway-error-response';

describe('ScopeEnforcer', () => {
  it('rejects missing scope distinctly', async () => {
    const enforcer = new ScopeEnforcer({
      async getGrant() {
        return {
          agentId: 'agent-1',
          scopes: ['GET:/allowed'],
          expiresAt: null,
          revokedAt: null,
        };
      },
    });

    await expect(
      enforcer.assertAllowed({ agentId: 'agent-1', routeScope: 'POST:/paid' }),
    ).rejects.toMatchObject<Partial<ScopeRejectionError>>({
      code: 'missing_scope',
    });
  });

  it('distinguishes expiry from missing scope', async () => {
    const enforcer = new ScopeEnforcer({
      async getGrant() {
        return {
          agentId: 'agent-1',
          scopes: ['POST:/paid'],
          expiresAt: new Date(Date.now() - 1_000).toISOString(),
          revokedAt: null,
        };
      },
    });

    await expect(
      enforcer.assertAllowed({ agentId: 'agent-1', routeScope: 'POST:/paid' }),
    ).rejects.toMatchObject<Partial<ScopeRejectionError>>({
      code: 'grant_expired',
    });
  });

  it('distinguishes revocation from missing scope', async () => {
    const enforcer = new ScopeEnforcer({
      async getGrant() {
        return {
          agentId: 'agent-1',
          scopes: ['POST:/paid'],
          expiresAt: null,
          revokedAt: new Date(Date.now() - 1_000).toISOString(),
        };
      },
    });

    await expect(
      enforcer.assertAllowed({ agentId: 'agent-1', routeScope: 'POST:/paid' }),
    ).rejects.toMatchObject<Partial<ScopeRejectionError>>({
      code: 'grant_revoked',
    });
  });

  it('fails closed when registry read fails on stale cache refresh', async () => {
    let callCount = 0;
    const enforcer = new ScopeEnforcer(
      {
        async getGrant() {
          callCount += 1;
          if (callCount === 1) {
            return {
              agentId: 'agent-1',
              scopes: ['POST:/paid'],
              expiresAt: null,
              revokedAt: null,
            };
          }
          throw new Error('registry down');
        },
      },
      {
        cacheSoftTtlMs: 1,
        cacheTtlMs: 5_000,
      },
    );

    await expect(
      enforcer.assertAllowed({ agentId: 'agent-1', routeScope: 'POST:/paid' }),
    ).resolves.toBeUndefined();

    await new Promise((resolve) => setTimeout(resolve, 5));

    await expect(
      enforcer.assertAllowed({ agentId: 'agent-1', routeScope: 'POST:/paid' }),
    ).rejects.toMatchObject<Partial<ScopeRejectionError>>({
      code: 'registry_unavailable',
    });
  });

  describe('unknown agent vs registry outage', () => {
    it('rejects an unregistered agent with grant_not_found', async () => {
      const enforcer = new ScopeEnforcer({
        async getGrant(agentId: string) {
          throw new GrantNotFoundError(agentId);
        },
      });

      await expect(
        enforcer.assertAllowed({ agentId: 'ghost', routeScope: 'POST:/paid' }),
      ).rejects.toMatchObject<Partial<ScopeRejectionError>>({ code: 'grant_not_found' });
    });

    it('rejects an agent with no on-chain entry (never registered or revoked) with grant_not_found', async () => {
      const enforcer = new ScopeEnforcer(
        new OnChainAgentRegistryReader({ getAgent: async () => null }),
      );

      await expect(
        enforcer.assertAllowed({ agentId: 'ghost', routeScope: 'renewals' }),
      ).rejects.toMatchObject<Partial<ScopeRejectionError>>({ code: 'grant_not_found' });
    });

    it('keeps registry_unavailable for RPC failures', async () => {
      const enforcer = new ScopeEnforcer(
        new OnChainAgentRegistryReader({
          getAgent: async () => {
            throw new Error('soroban rpc: ECONNREFUSED');
          },
        }),
      );

      await expect(
        enforcer.assertAllowed({ agentId: 'agent-1', routeScope: 'renewals' }),
      ).rejects.toMatchObject<Partial<ScopeRejectionError>>({ code: 'registry_unavailable' });
    });

    it('reports grant_not_found when an agent is revoked after its grant was cached', async () => {
      let registered = true;
      const enforcer = new ScopeEnforcer(
        new OnChainAgentRegistryReader({
          getAgent: async () => (registered ? { scopeMask: 0b1, expiresAtSec: null } : null),
        }),
        { cacheSoftTtlMs: 1, cacheTtlMs: 5_000 },
      );

      await expect(
        enforcer.assertAllowed({ agentId: 'agent-1', routeScope: 'renewals' }),
      ).resolves.toBeUndefined();

      registered = false;
      await new Promise((resolve) => setTimeout(resolve, 5));

      await expect(
        enforcer.assertAllowed({ agentId: 'agent-1', routeScope: 'renewals' }),
      ).rejects.toMatchObject<Partial<ScopeRejectionError>>({ code: 'grant_not_found' });
    });

    it('maps grant_not_found to a 403 with a stable gateway code', () => {
      expect(
        toPublicGatewayError(new ScopeRejectionError('grant_not_found', 'agent has no registry grant')),
      ).toMatchObject({ code: 'GATEWAY_SCOPE_DENIED', httpStatus: 403 });
    });
  });
});
