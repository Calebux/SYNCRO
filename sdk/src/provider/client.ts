import { createHash } from 'node:crypto';

/**
 * Provider management client for the gateway's provider routes.
 *
 * Authenticates with provider credentials (provider id + provider secret),
 * never with agent keys. All gateway taxonomy errors are mapped to typed
 * SDK errors via {@link mapGatewayError}.
 */

export interface ProviderCredentials {
  /** Provider identifier issued by the gateway. */
  providerId: string;
  /** Provider secret issued by the gateway. */
  providerSecret: string;
}

export interface ProviderClientOptions {
  /** Base URL of the gateway, e.g. `https://gateway.example.com`. */
  baseUrl: string;
  /** Provider credentials used to authenticate management requests. */
  credentials: ProviderCredentials;
  /** Optional fetch implementation (defaults to global fetch). */
  fetch?: typeof fetch;
  /** Optional request timeout in milliseconds. */
  timeoutMs?: number;
}

export interface PaginationParams {
  /** Opaque cursor returned by a previous page. */
  cursor?: string;
  /** 1-based page number (alternative to cursor). */
  page?: number;
  /** Maximum number of items per page. */
  limit?: number;
}

export interface Page<T> {
  items: T[];
  nextCursor?: string;
  total?: number;
}

export interface Route {
  id: string;
  providerId: string;
  model: string;
  upstream: string;
  enabled: boolean;
  createdAt?: string;
  updatedAt?: string;
  [key: string]: unknown;
}

export interface UpsertRouteInput {
  model: string;
  upstream: string;
  enabled?: boolean;
  [key: string]: unknown;
}

export interface RateCard {
  id?: string;
  providerId?: string;
  model: string;
  inputPerMillion: number;
  outputPerMillion: number;
  currency?: string;
  effectiveFrom?: string;
  [key: string]: unknown;
}

export interface RevenueQuery {
  from?: string;
  to?: string;
  model?: string;
  [key: string]: unknown;
}

export interface Revenue {
  providerId: string;
  currency: string;
  gross: number;
  fees: number;
  net: number;
  period?: { from?: string; to?: string };
  [key: string]: unknown;
}

export interface Payout {
  id: string;
  providerId: string;
  amount: number;
  currency: string;
  status: string;
  createdAt?: string;
  paidAt?: string;
  [key: string]: unknown;
}

export interface PayoutQuery {
  status?: string;
  from?: string;
  to?: string;
  [key: string]: unknown;
}

/* -------------------------------------------------------------------------- */
/* Typed errors                                                               */
/* -------------------------------------------------------------------------- */

export type GatewayErrorCode =
  | 'UNAUTHENTICATED'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'VALIDATION_ERROR'
  | 'CONFLICT'
  | 'RATE_LIMITED'
  | 'QUOTA_EXCEEDED'
  | 'PROVIDER_UNAVAILABLE'
  | 'UPSTREAM_ERROR'
  | 'TIMEOUT'
  | 'INTERNAL_ERROR'
  | 'UNKNOWN';

export class ProviderSdkError extends Error {
  readonly code: GatewayErrorCode;
  readonly status?: number;
  readonly requestId?: string;
  readonly details?: unknown;

  constructor(
    message: string,
    code: GatewayErrorCode,
    opts: { status?: number; requestId?: string; details?: unknown } = {},
  ) {
    super(message);
    this.name = new.target.name;
    this.code = code;
    this.status = opts.status;
    this.requestId = opts.requestId;
    this.details = opts.details;
  }
}

export class AuthenticationError extends ProviderSdkError {
  constructor(message: string, opts: { status?: number; requestId?: string; details?: unknown } = {}) {
    super(message, 'UNAUTHENTICATED', opts);
  }
}

export class ForbiddenError extends ProviderSdkError {
  constructor(message: string, opts: { status?: number; requestId?: string; details?: unknown } = {}) {
    super(message, 'FORBIDDEN', opts);
  }
}

export class NotFoundError extends ProviderSdkError {
  constructor(message: string, opts: { status?: number; requestId?: string; details?: unknown } = {}) {
    super(message, 'NOT_FOUND', opts);
  }
}

export class ValidationError extends ProviderSdkError {
  constructor(message: string, opts: { status?: number; requestId?: string; details?: unknown } = {}) {
    super(message, 'VALIDATION_ERROR', opts);
  }
}

export class ConflictError extends ProviderSdkError {
  constructor(message: string, opts: { status?: number; requestId?: string; details?: unknown } = {}) {
    super(message, 'CONFLICT', opts);
  }
}

export class RateLimitError extends ProviderSdkError {
  readonly retryAfterMs?: number;

  constructor(
    message: string,
    opts: { status?: number; requestId?: string; details?: unknown; retryAfterMs?: number } = {},
  ) {
    super(message, 'RATE_LIMITED', opts);
    this.retryAfterMs = opts.retryAfterMs;
  }
}

export class QuotaExceededError extends ProviderSdkError {
  constructor(message: string, opts: { status?: number; requestId?: string; details?: unknown } = {}) {
    super(message, 'QUOTA_EXCEEDED', opts);
  }
}

export class ProviderUnavailableError extends ProviderSdkError {
  constructor(message: string, opts: { status?: number; requestId?: string; details?: unknown } = {}) {
    super(message, 'PROVIDER_UNAVAILABLE', opts);
  }
}

export class UpstreamError extends ProviderSdkError {
  constructor(message: string, opts: { status?: number; requestId?: string; details?: unknown } = {}) {
    super(message, 'UPSTREAM_ERROR', opts);
  }
}

export class TimeoutError extends ProviderSdkError {
  constructor(message: string, opts: { status?: number; requestId?: string; details?: unknown } = {}) {
    super(message, 'TIMEOUT', opts);
  }
}

export class InternalError extends ProviderSdkError {
  constructor(message: string, opts: { status?: number; requestId?: string; details?: unknown } = {}) {
    super(message, 'INTERNAL_ERROR', opts);
  }
}

export class UnknownGatewayError extends ProviderSdkError {
  constructor(message: string, opts: { status?: number; requestId?: string; details?: unknown } = {}) {
    super(message, 'UNKNOWN', opts);
  }
}

const ERROR_CODE_MAP: Record<string, new (message: string, opts?: any) => ProviderSdkError> = {
  UNAUTHENTICATED: AuthenticationError,
  UNAUTHORIZED: AuthenticationError,
  INVALID_CREDENTIALS: AuthenticationError,
  FORBIDDEN: ForbiddenError,
  PERMISSION_DENIED: ForbiddenError,
  NOT_FOUND: NotFoundError,
  RESOURCE_NOT_FOUND: NotFoundError,
  VALIDATION_ERROR: ValidationError,
  INVALID_REQUEST: ValidationError,
  BAD_REQUEST: ValidationError,
  CONFLICT: ConflictError,
  ALREADY_EXISTS: ConflictError,
  RATE_LIMITED: RateLimitError,
  RATE_LIMIT_EXCEEDED: RateLimitError,
  TOO_MANY_REQUESTS: RateLimitError,
  QUOTA_EXCEEDED: QuotaExceededError,
  PROVIDER_UNAVAILABLE: ProviderUnavailableError,
  UPSTREAM_ERROR: UpstreamError,
  BAD_GATEWAY: UpstreamError,
  TIMEOUT: TimeoutError,
  GATEWAY_TIMEOUT: TimeoutError,
  INTERNAL_ERROR: InternalError,
  INTERNAL: InternalError,
};

const STATUS_CODE_MAP: Record<number, GatewayErrorCode> = {
  400: 'VALIDATION_ERROR',
  401: 'UNAUTHENTICATED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  408: 'TIMEOUT',
  409: 'CONFLICT',
  422: 'VALIDATION_ERROR',
  429: 'RATE_LIMITED',
  500: 'INTERNAL_ERROR',
  502: 'UPSTREAM_ERROR',
  503: 'PROVIDER_UNAVAILABLE',
  504: 'TIMEOUT',
};

/**
 * Maps a gateway error payload (or HTTP status) to a typed SDK error.
 */
export function mapGatewayError(
  payload: unknown,
  status?: number,
  requestId?: string,
): ProviderSdkError {
  const body = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
  const nested = (body.error && typeof body.error === 'object' ? body.error : body) as Record<
    string,
    unknown
  >;

  const rawCode =
    (typeof nested.code === 'string' && nested.code) ||
    (typeof body.code === 'string' && body.code) ||
    undefined;

  const message =
    (typeof nested.message === 'string' && nested.message) ||
    (typeof body.message === 'string' && body.message) ||
    (rawCode ? `Gateway error: ${rawCode}` : `Gateway error${status ? ` (HTTP ${status})` : ''}`);

  const opts: { status?: number; requestId?: string; details?: unknown; retryAfterMs?: number } = {
    status,
    requestId,
    details: body.details ?? nested.details,
  };

  if (typeof nested.retryAfterMs === 'number') {
    opts.retryAfterMs = nested.retryAfterMs;
  }

  if (rawCode) {
    const normalized = rawCode.toUpperCase().replace(/[\s-]+/g, '_');
    const Ctor = ERROR_CODE_MAP[normalized];
    if (Ctor) {
      return new Ctor(message, opts);
    }
  }

  if (status !== undefined && STATUS_CODE_MAP[status]) {
    const code = STATUS_CODE_MAP[status];
    const Ctor = ERROR_CODE_MAP[code];
    if (Ctor) {
      return new Ctor(message, opts);
    }
  }

  return new UnknownGatewayError(message, opts);
}

/* -------------------------------------------------------------------------- */
/* Client                                                                     */
/* -------------------------------------------------------------------------- */

export class ProviderClient {
  private readonly baseUrl: string;
  private readonly credentials: ProviderCredentials;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(options: ProviderClientOptions) {
    if (!options?.baseUrl) {
      throw new ValidationError('ProviderClient requires a baseUrl');
    }
    if (!options.credentials?.providerId || !options.credentials?.providerSecret) {
      throw new AuthenticationError(
        'ProviderClient requires provider credentials (providerId and providerSecret)',
      );
    }
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.credentials = options.credentials;
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? 30_000;
  }

  /* ------------------------------ Routes ------------------------------ */

  async listRoutes(params: PaginationParams = {}): Promise<Page<Route>> {
    const query = this.buildQuery(params);
    const res = await this.request<Page<Route> | Route[]>('GET', `/provider/routes${query}`);
    return this.normalizePage<Route>(res);
  }

  async *iterateRoutes(params: PaginationParams = {}): AsyncGenerator<Route, void, void> {
    yield* this.paginate<Route>((p) => this.listRoutes(p), params);
  }

  async upsertRoute(input: UpsertRouteInput): Promise<Route> {
    return this.request<Route>('PUT', '/provider/routes', input);
  }

  /* ---------------------------- Rate cards ---------------------------- */

  async setRateCard(card: RateCard): Promise<RateCard> {
    return this.request<RateCard>('PUT', '/provider/rate-cards', card);
  }

  async getRateCard(model: string): Promise<RateCard> {
    return this.request<RateCard>(
      'GET',
      `/provider/rate-cards/${encodeURIComponent(model)}`,
    );
  }

  /* ----------------------------- Revenue ------------------------------ */

  async getRevenue(query: RevenueQuery = {}): Promise<Revenue> {
    const qs = this.buildQuery(query as PaginationParams);
    return this.request<Revenue>('GET', `/provider/revenue${qs}`);
  }

  /* ----------------------------- Payouts ------------------------------ */

  async getPayouts(params: PayoutQuery & PaginationParams = {}): Promise<Page<Payout>> {
    const qs = this.buildQuery(params);
    const res = await this.request<Page<Payout> | Payout[]>('GET', `/provider/payouts${qs}`);
    return this.normalizePage<Payout>(res);
  }

  async *iteratePayouts(params: PayoutQuery & PaginationParams = {}): AsyncGenerator<Payout, void, void> {
    yield* this.paginate<Payout>((p) => this.getPayouts({ ...params, ...p }), params);
  }

  /* --------------------------- Internals ------------------------------ */

  private async *paginate<T>(
    fetchPage: (params: PaginationParams) => Promise<Page<T>>,
    initial: PaginationParams,
  ): AsyncGenerator<T, void, void> {
    let cursor = initial.cursor;
    let page = initial.page;
    const limit = initial.limit;

    // Cursor-based pagination takes precedence when a cursor is provided.
    while (true) {
      const result = await fetchPage({ cursor, page, limit });
      for (const item of result.items) {
        yield item;
      }
      if (result.nextCursor) {
        cursor = result.nextCursor;
        page = undefined;
        continue;
      }
      // Fall back to page-based pagination when the gateway reports a total.
      if (
        cursor === undefined &&
        page !== undefined &&
        result.total !== undefined &&
        limit !== undefined &&
        page * limit < result.total
      ) {
        page += 1;
        continue;
      }
      break;
    }
  }

  private normalizePage<T>(res: Page<T> | T[]): Page<T> {
    if (Array.isArray(res)) {
      return { items: res };
    }
    if (res && Array.isArray(res.items)) {
      return res;
    }
    return { items: [] };
  }

  private buildQuery(params: Record<string, unknown>): string {
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(params ?? {})) {
      if (value === undefined || value === null) continue;
      if (typeof value === 'object') {
        search.set(key, JSON.stringify(value));
      } else {
        search.set(key, String(value));
      }
    }
    const qs = search.toString();
    return qs ? `?${qs}` : '';
  }

  private authHeader(): string {
    // Provider credentials are sent as a Basic-style pair, never as an agent key.
    const raw = `${this.credentials.providerId}:${this.credentials.providerSecret}`;
    const encoded = Buffer.from(raw, 'utf8').toString('base64');
    return `Provider ${encoded}`;
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers: {
          Authorization: this.authHeader(),
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'X-Provider-Id': this.credentials.providerId,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (err) {
      clearTimeout(timer);
      if ((err as { name?: string })?.name === 'AbortError') {
        throw new TimeoutError(`Request to ${path} timed out after ${this.timeoutMs}ms`);
      }
      throw new ProviderUnavailableError(
        `Failed to reach gateway: ${(err as Error)?.message ?? String(err)}`,
      );
    } finally {
      clearTimeout(timer);
    }

    const requestId = response.headers.get('x-request-id') ?? undefined;
    const text = await response.text();
    let parsed: unknown = undefined;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = { message: text };
      }
    }

    if (!response.ok) {
      throw mapGatewayError(parsed, response.status, requestId);
    }

    return parsed as T;
  }
}

/**
 * Deterministic helper used by tests to build a provider secret-shaped value
 * without embedding a literal credential in source.
 */
export function buildTestProviderSecret(seed: string): string {
  return createHash('sha256').update(seed).digest('hex');
}