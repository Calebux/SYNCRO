import {
  AgentRegistryClient,
  VirtualCardClient,
  type AgentRecord,
  type CapUsage,
  type Scope,
  type TransactionBuilder,
} from './generated/index.js';

/**
 * Error thrown when a scope fails local validation before submission.
 */
export class ScopeValidationError extends Error {
  readonly code = 'SCOPE_VALIDATION_ERROR';
  readonly scope: unknown;

  constructor(message: string, scope?: unknown) {
    super(message);
    this.name = 'ScopeValidationError';
    this.scope = scope;
  }
}

/**
 * Error thrown when any other input fails local validation.
 */
export class ValidationError extends Error {
  readonly code = 'VALIDATION_ERROR';
  readonly field?: string;

  constructor(message: string, field?: string) {
    super(message);
    this.name = 'ValidationError';
    this.field = field;
  }
}

/**
 * Error thrown when the backend rejects a request.
 */
export class PrincipalClientError extends Error {
  readonly code: string;
  readonly status?: number;
  readonly details?: unknown;

  constructor(message: string, code = 'PRINCIPAL_CLIENT_ERROR', status?: number, details?: unknown) {
    super(message);
    this.name = 'PrincipalClientError';
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

export interface PrincipalClientConfig {
  /** Base URL of the agent-console HTTP API. */
  baseUrl: string;
  /** Principal session token or API key used to authenticate requests. */
  sessionToken?: string;
  /** Optional custom fetch implementation (defaults to global fetch). */
  fetch?: typeof fetch;
}

export interface RegisterAgentInput {
  /** Human-readable agent name. */
  name: string;
  /** Optional description of the agent's purpose. */
  description?: string;
  /** Optional initial scopes granted to the agent. */
  scopes?: Scope[];
  /** Optional metadata attached to the agent record. */
  metadata?: Record<string, unknown>;
}

export interface SetScopeInput {
  /** Agent id to update. */
  agentId: string;
  /** Scopes to grant to the agent. */
  scopes: Scope[];
}

export interface SetCapInput {
  /** Agent id to cap. */
  agentId: string;
  /** Maximum spend in the smallest currency unit (e.g. cents). */
  maxAmount: number;
  /** Currency code, e.g. "USD". */
  currency: string;
  /** Optional cap period, e.g. "daily" | "monthly" | "total". */
  period?: 'daily' | 'monthly' | 'total';
  /** Optional expiry timestamp (ISO 8601). */
  expiresAt?: string;
}

export interface RevokeAgentInput {
  /** Agent id to revoke. */
  agentId: string;
  /** Optional reason for revocation. */
  reason?: string;
}

export interface ListAgentsInput {
  /** Optional status filter. */
  status?: 'active' | 'revoked' | 'all';
  /** Optional pagination cursor. */
  cursor?: string;
  /** Optional page size. */
  limit?: number;
}

export interface ListAgentsResult {
  agents: AgentRecord[];
  nextCursor?: string;
}

export interface GetCapUsageInput {
  /** Agent id whose cap usage to fetch. */
  agentId: string;
  /** Optional cap id to scope the usage query. */
  capId?: string;
}

/**
 * Allowed call-type scope ids. Scopes must be one of these ids or a
 * namespaced form of the shape `<namespace>:<callType>`.
 */
export const ALLOWED_CALL_TYPE_SCOPE_IDS: readonly string[] = [
  'channels:read',
  'channels:write',
  'messages:read',
  'messages:write',
  'payments:read',
  'payments:write',
  'agents:read',
  'agents:write',
  'caps:read',
  'caps:write',
];

const SCOPE_PATTERN = /^[a-z][a-z0-9-]*(?::[a-z][a-z0-9-]*)+$/;

function validateScope(scope: unknown): asserts scope is Scope {
  if (typeof scope === 'string') {
    if (!SCOPE_PATTERN.test(scope)) {
      throw new ScopeValidationError(
        `Invalid scope "${scope}": expected "<namespace>:<callType>" format`,
        scope,
      );
    }
    if (!ALLOWED_CALL_TYPE_SCOPE_IDS.includes(scope)) {
      throw new ScopeValidationError(
        `Unknown scope "${scope}": not in allowed call-type scope ids`,
        scope,
      );
    }
    return;
  }

  if (scope && typeof scope === 'object') {
    const candidate = scope as Record<string, unknown>;
    const id = candidate.id ?? candidate.scopeId ?? candidate.callType;
    if (typeof id !== 'string') {
      throw new ScopeValidationError(
        'Scope object must include a string "id", "scopeId", or "callType" field',
        scope,
      );
    }
    if (!SCOPE_PATTERN.test(id)) {
      throw new ScopeValidationError(
        `Invalid scope id "${id}": expected "<namespace>:<callType>" format`,
        scope,
      );
    }
    if (!ALLOWED_CALL_TYPE_SCOPE_IDS.includes(id)) {
      throw new ScopeValidationError(
        `Unknown scope id "${id}": not in allowed call-type scope ids`,
        scope,
      );
    }
    return;
  }

  throw new ScopeValidationError('Scope must be a string or scope object', scope);
}

function validateScopes(scopes: unknown): asserts scopes is Scope[] {
  if (!Array.isArray(scopes)) {
    throw new ScopeValidationError('Scopes must be an array', scopes);
  }
  if (scopes.length === 0) {
    throw new ScopeValidationError('Scopes array must not be empty', scopes);
  }
  for (const scope of scopes) {
    validateScope(scope);
  }
}

function assertNonEmptyString(value: unknown, field: string): asserts value is string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new ValidationError(`"${field}" must be a non-empty string`, field);
  }
}

/**
 * Typed client for principals to manage agents, scopes, caps, and revocation.
 *
 * Built on the generated transaction builders in `sdk/src/generated/` and the
 * agent-console HTTP routes for reads and session-authenticated operations.
 */
export class PrincipalClient {
  private readonly baseUrl: string;
  private readonly sessionToken?: string;
  private readonly fetchImpl: typeof fetch;
  private readonly agentRegistry: AgentRegistryClient;
  private readonly virtualCard: VirtualCardClient;

  constructor(config: PrincipalClientConfig) {
    if (!config || typeof config.baseUrl !== 'string' || config.baseUrl.trim().length === 0) {
      throw new ValidationError('"baseUrl" must be a non-empty string', 'baseUrl');
    }
    this.baseUrl = config.baseUrl.replace(/\/+$/, '');
    this.sessionToken = config.sessionToken;
    this.fetchImpl = config.fetch ?? globalThis.fetch;
    if (typeof this.fetchImpl !== 'function') {
      throw new ValidationError('A fetch implementation is required', 'fetch');
    }
    this.agentRegistry = new AgentRegistryClient({
      baseUrl: this.baseUrl,
      sessionToken: this.sessionToken,
      fetch: this.fetchImpl,
    });
    this.virtualCard = new VirtualCardClient({
      baseUrl: this.baseUrl,
      sessionToken: this.sessionToken,
      fetch: this.fetchImpl,
    });
  }

  /**
   * Register a new agent with the principal's registry.
   */
  async registerAgent(input: RegisterAgentInput): Promise<AgentRecord> {
    if (!input || typeof input !== 'object') {
      throw new ValidationError('RegisterAgentInput is required', 'input');
    }
    assertNonEmptyString(input.name, 'name');
    if (input.scopes !== undefined) {
      validateScopes(input.scopes);
    }

    const builder: TransactionBuilder = this.agentRegistry
      .transaction()
      .registerAgent({
        name: input.name,
        description: input.description,
        scopes: input.scopes,
        metadata: input.metadata,
      });

    return this.submit<AgentRecord>(builder, '/agents/register');
  }

  /**
   * Set (replace) the scopes granted to an agent.
   */
  async setScope(input: SetScopeInput): Promise<AgentRecord> {
    if (!input || typeof input !== 'object') {
      throw new ValidationError('SetScopeInput is required', 'input');
    }
    assertNonEmptyString(input.agentId, 'agentId');
    validateScopes(input.scopes);

    const builder: TransactionBuilder = this.agentRegistry
      .transaction()
      .setScope({
        agentId: input.agentId,
        scopes: input.scopes,
      });

    return this.submit<AgentRecord>(builder, `/agents/${encodeURIComponent(input.agentId)}/scopes`);
  }

  /**
   * Set a spending cap for an agent.
   */
  async setCap(input: SetCapInput): Promise<CapUsage> {
    if (!input || typeof input !== 'object') {
      throw new ValidationError('SetCapInput is required', 'input');
    }
    assertNonEmptyString(input.agentId, 'agentId');
    if (typeof input.maxAmount !== 'number' || !Number.isFinite(input.maxAmount) || input.maxAmount <= 0) {
      throw new ValidationError('"maxAmount" must be a positive finite number', 'maxAmount');
    }
    assertNonEmptyString(input.currency, 'currency');
    if (input.period !== undefined && !['daily', 'monthly', 'total'].includes(input.period)) {
      throw new ValidationError('"period" must be one of "daily", "monthly", "total"', 'period');
    }
    if (input.expiresAt !== undefined) {
      const parsed = Date.parse(input.expiresAt);
      if (Number.isNaN(parsed)) {
        throw new ValidationError('"expiresAt" must be a valid ISO 8601 timestamp', 'expiresAt');
      }
    }

    const builder: TransactionBuilder = this.virtualCard
      .transaction()
      .setCap({
        agentId: input.agentId,
        maxAmount: input.maxAmount,
        currency: input.currency,
        period: input.period,
        expiresAt: input.expiresAt,
      });

    return this.submit<CapUsage>(builder, `/agents/${encodeURIComponent(input.agentId)}/caps`);
  }

  /**
   * Revoke an agent's authority. Subsequent calls made by the agent are rejected.
   */
  async revokeAgent(input: RevokeAgentInput): Promise<AgentRecord> {
    if (!input || typeof input !== 'object') {
      throw new ValidationError('RevokeAgentInput is required', 'input');
    }
    assertNonEmptyString(input.agentId, 'agentId');

    const builder: TransactionBuilder = this.agentRegistry
      .transaction()
      .revokeAgent({
        agentId: input.agentId,
        reason: input.reason,
      });

    return this.submit<AgentRecord>(builder, `/agents/${encodeURIComponent(input.agentId)}/revoke`);
  }

  /**
   * List agents registered by the principal.
   */
  async listAgents(input: ListAgentsInput = {}): Promise<ListAgentsResult> {
    if (input.status !== undefined && !['active', 'revoked', 'all'].includes(input.status)) {
      throw new ValidationError('"status" must be one of "active", "revoked", "all"', 'status');
    }
    if (input.limit !== undefined && (typeof input.limit !== 'number' || input.limit <= 0)) {
      throw new ValidationError('"limit" must be a positive number', 'limit');
    }

    const params = new URLSearchParams();
    if (input.status !== undefined) params.set('status', input.status);
    if (input.cursor !== undefined) params.set('cursor', input.cursor);
    if (input.limit !== undefined) params.set('limit', String(input.limit));

    const query = params.toString();
    const path = query.length > 0 ? `/agents?${query}` : '/agents';
    return this.request<ListAgentsResult>('GET', path);
  }

  /**
   * Fetch cap usage for an agent.
   */
  async getCapUsage(input: GetCapUsageInput): Promise<CapUsage> {
    if (!input || typeof input !== 'object') {
      throw new ValidationError('GetCapUsageInput is required', 'input');
    }
    assertNonEmptyString(input.agentId, 'agentId');

    const params = new URLSearchParams();
    if (input.capId !== undefined) params.set('capId', input.capId);
    const query = params.toString();
    const base = `/agents/${encodeURIComponent(input.agentId)}/caps/usage`;
    const path = query.length > 0 ? `${base}?${query}` : base;
    return this.request<CapUsage>('GET', path);
  }

  private async submit<T>(builder: TransactionBuilder, path: string): Promise<T> {
    let payload: unknown;
    try {
      payload = builder.build();
    } catch (err) {
      throw new PrincipalClientError(
        err instanceof Error ? err.message : 'Failed to build transaction',
        'TRANSACTION_BUILD_ERROR',
      );
    }
    return this.request<T>('POST', path, payload);
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const headers: Record<string, string> = {
      accept: 'application/json',
    };
    if (body !== undefined) {
      headers['content-type'] = 'application/json';
    }
    if (this.sessionToken) {
      headers.authorization = `Bearer ${this.sessionToken}`;
    }

    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
    } catch (err) {
      throw new PrincipalClientError(
        err instanceof Error ? err.message : 'Network request failed',
        'NETWORK_ERROR',
      );
    }

    const text = await response.text();
    let parsed: unknown;
    if (text.length > 0) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
    }

    if (!response.ok) {
      const errorBody = parsed as Record<string, unknown> | undefined;
      const message =
        (errorBody && typeof errorBody.message === 'string' && errorBody.message) ||
        (errorBody && typeof errorBody.error === 'string' && errorBody.error) ||
        `Request failed with status ${response.status}`;
      const code =
        (errorBody && typeof errorBody.code === 'string' && errorBody.code) ||
        `HTTP_${response.status}`;
      throw new PrincipalClientError(message, code, response.status, parsed);
    }

    return parsed as T;
  }
}