import { AgentRegistryGrant, ScopeCheckRequest, ScopeRejectionError } from './types';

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
    let grant: AgentRegistryGrant;

    try {
      grant = await this.reader.getGrant(request.agentId);
    } catch {
      throw new ScopeRejectionError(
        'registry_unavailable',
        'agent registry unavailable; refusing paid request',
      );
    }

    this.validateGrant(grant, request.routeScope);
  }

  private validateGrant(grant: AgentRegistryGrant, routeScope: string): void {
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

