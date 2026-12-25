
import {
  AgentRegistryGrant,
  GrantNotFoundError,
  ScopeCheckRequest,
  ScopeRejectionError,
} from './types';

export interface AgentRegistryReader {
  getGrant(agentId: string): Promise<AgentRegistryGrant>;
}

export class ScopeEnforcer {
  constructor(private readonly reader: AgentRegistryReader) {}

  /** Drop a cached grant so a replacement is visible on the next call. */
  invalidate(agentId: string): void {
    const reader = this.reader as AgentRegistryReader & {
      invalidate?: (id: string) => void;
    };

    reader.invalidate?.(agentId);
  }

  async assertAllowed(request: ScopeCheckRequest): Promise<void> {
    try {
      const grant = await this.reader.getGrant(request.agentId);
      this.validateGrant(grant, request.routeScope);
    } catch (error) {
      if (error instanceof ScopeRejectionError) {
        throw error;
      }

      if (error instanceof GrantNotFoundError) {
        this.invalidate(request.agentId);

        throw new ScopeRejectionError(
          'grant_not_found',
          'agent has no registry grant',
        );
      }

      throw new ScopeRejectionError(
        'registry_unavailable',
        'agent registry unavailable; refusing paid request',
      );
    }
  }

  private validateGrant(
    grant: AgentRegistryGrant,
    routeScope: string,
  ): void {
    const now = Date.now();

    if (grant.revokedAt && Date.parse(grant.revokedAt) <= now) {
      throw new ScopeRejectionError('grant_revoked', 'agent grant revoked');
    }

    if (grant.expiresAt && Date.parse(grant.expiresAt) <= now) {
      throw new ScopeRejectionError('grant_expired', 'agent grant expired');
    }

    if (!grant.scopes.includes(routeScope)) {
      throw new ScopeRejectionError(
        'missing_scope',
        `agent missing scope ${routeScope}`,
      );
    }
  }
}
