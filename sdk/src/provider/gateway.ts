import { pricing, type RoutePricing, type PricingDeclarationInput } from './pricing.js';

export interface HostedGatewayConfig {
  target: string;
  pricing: PricingDeclarationInput | RoutePricing;
  apiKey?: string;
  webhookSecret?: string;
}

export function hostedGateway(config: HostedGatewayConfig): {
  target: string;
  pricing: RoutePricing;
  config: HostedGatewayConfig;
} {
  const routePricing = typeof config.pricing === 'object' && config.pricing !== null && 'match' in config.pricing
    ? (config.pricing as RoutePricing)
    : pricing(config.pricing);

  return {
    target: config.target,
    pricing: routePricing,
    config,
  };
}

/**
 * Typed error raised when an agent session cannot be established, refreshed,
 * or is rejected by the gateway (expired / revoked session).
 */
export class AuthError extends Error {
  readonly code: AuthErrorCode;
  readonly status?: number;
  readonly cause?: unknown;

  constructor(
    message: string,
    options: { code?: AuthErrorCode; status?: number; cause?: unknown } = {},
  ) {
    super(message);
    this.name = 'AuthError';
    this.code = options.code ?? 'auth_error';
    this.status = options.status;
    this.cause = options.cause;
    Object.setPrototypeOf(this, AuthError.prototype);
  }
}

export type AuthErrorCode =
  | 'auth_error'
  | 'session_expired'
  | 'session_revoked'
  | 'session_unavailable'
  | 'challenge_failed'
  | 'signature_failed'
  | 'token_exchange_failed';

/** A signer signs the gateway challenge payload and returns a signature string. */
export interface AgentSigner {
  /** Identifier of the agent (e.g. address, key id, DID). */
  readonly id?: string;
  /** Sign the challenge payload (string or bytes) and return the signature. */
  sign(payload: string | Uint8Array): Promise<string> | string;
}

export interface AgentSessionOptions {
  signer: AgentSigner;
  gatewayUrl: string;
  /** Optional fetch implementation (defaults to globalThis.fetch). */
  fetch?: typeof fetch;
  /** Optional extra headers sent with every gateway request. */
  headers?: Record<string, string>;
  /** Refresh this many milliseconds before the token expires. Default: 60_000. */
  refreshSkewMs?: number;
  /** Maximum number of retries for transient refresh failures. Default: 3. */
  maxRetries?: number;
  /** Base delay (ms) for exponential backoff between retries. Default: 250. */
  retryBaseDelayMs?: number;
  /** Optional hook invoked whenever a new token is obtained. */
  onToken?: (token: string, expiresAt: number) => void;
  /** Optional hook invoked when the session is closed. */
  onClose?: () => void;
}

export interface AgentSession {
  /** Returns a valid session token, refreshing it if necessary. */
  getToken(): Promise<string>;
  /** Forces a refresh of the session token. */
  refresh(): Promise<string>;
  /** Stops background refresh and clears in-memory tokens. */
  close(): void;
  /** Whether the session has been closed. */
  readonly closed: boolean;
  /** Current token expiry timestamp (ms since epoch), if known. */
  readonly expiresAt: number | null;
}

interface ChallengeResponse {
  challenge: string;
  challengeId?: string;
  expiresAt?: number | string;
}

interface TokenResponse {
  token?: string;
  accessToken?: string;
  sessionToken?: string;
  expiresAt?: number | string;
  expiresIn?: number | string;
  refreshToken?: string;
}

const DEFAULT_REFRESH_SKEW_MS = 60_000;
const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_RETRY_BASE_DELAY_MS = 250;

function joinUrl(base: string, path: string): string {
  const trimmedBase = base.replace(/\/+$/, '');
  const trimmedPath = path.replace(/^\/+/, '');
  return `${trimmedBase}/${trimmedPath}`;
}

function parseExpiry(value: unknown, fallbackMs: number): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    // Heuristic: values below 1e12 are seconds, otherwise milliseconds.
    return value < 1e12 ? value * 1000 : value;
  }
  if (typeof value === 'string' && value.length > 0) {
    const asNumber = Number(value);
    if (Number.isFinite(asNumber)) {
      return asNumber < 1e12 ? asNumber * 1000 : asNumber;
    }
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return fallbackMs;
}

function isTransientStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || (status >= 500 && status <= 599);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function readJsonSafe(response: Response): Promise<unknown> {
  try {
    const text = await response.text();
    if (!text) return undefined;
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  } catch {
    return undefined;
  }
}

function extractErrorMessage(body: unknown, fallback: string): string {
  if (typeof body === 'string' && body.trim()) return body.trim();
  if (body && typeof body === 'object') {
    const record = body as Record<string, unknown>;
    for (const key of ['error', 'message', 'detail', 'reason']) {
      const value = record[key];
      if (typeof value === 'string' && value.trim()) return value.trim();
      if (value && typeof value === 'object') {
        const nested = (value as Record<string, unknown>).message;
        if (typeof nested === 'string' && nested.trim()) return nested.trim();
      }
    }
  }
  return fallback;
}

function classifyAuthFailure(status: number, message: string): AuthErrorCode {
  const lower = message.toLowerCase();
  if (status === 401 || status === 403) {
    if (lower.includes('revok')) return 'session_revoked';
    if (lower.includes('expir')) return 'session_expired';
    return 'session_expired';
  }
  return 'session_unavailable';
}

export function createAgentSession(options: AgentSessionOptions): AgentSession {
  const {
    signer,
    gatewayUrl,
    headers: extraHeaders,
    refreshSkewMs = DEFAULT_REFRESH_SKEW_MS,
    maxRetries = DEFAULT_MAX_RETRIES,
    retryBaseDelayMs = DEFAULT_RETRY_BASE_DELAY_MS,
    onToken,
    onClose,
  } = options;

  if (!signer || typeof signer.sign !== 'function') {
    throw new AuthError('createAgentSession requires a signer with a sign() method', {
      code: 'auth_error',
    });
  }
  if (!gatewayUrl || typeof gatewayUrl !== 'string') {
    throw new AuthError('createAgentSession requires a gatewayUrl', { code: 'auth_error' });
  }

  const fetchImpl: typeof fetch = options.fetch ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    throw new AuthError('No fetch implementation available for agent session', {
      code: 'auth_error',
    });
  }

  // Tokens are kept in memory only.
  let token: string | null = null;
  let expiresAt: number | null = null;
  let closed = false;
  let refreshTimer: ReturnType<typeof setTimeout> | null = null;
  let inflight: Promise<string> | null = null;

  const baseHeaders = (): Record<string, string> => ({
    'content-type': 'application/json',
    accept: 'application/json',
    ...(extraHeaders ?? {}),
  });

  function clearTimer(): void {
    if (refreshTimer !== null) {
      clearTimeout(refreshTimer);
      refreshTimer = null;
    }
  }

  function scheduleRefresh(): void {
    clearTimer();
    if (closed || expiresAt === null) return;
    const now = Date.now();
    const lead = Math.max(0, Math.min(refreshSkewMs, Math.floor((expiresAt - now) / 2)));
    const delay = Math.max(0, expiresAt - now - lead);
    refreshTimer = setTimeout(() => {
      refreshTimer = null;
      if (closed) return;
      // Fire-and-forget; errors are surfaced on the next getToken().
      void refreshInternal().catch(() => {
        /* handled on next getToken() */
      });
    }, delay);
    // Do not keep the process alive solely for the refresh timer.
    if (typeof (refreshTimer as { unref?: () => void }).unref === 'function') {
      (refreshTimer as { unref: () => void }).unref();
    }
  }

  async function withRetry<T>(operation: () => Promise<T>, label: string): Promise<T> {
    let lastError: unknown;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        return await operation();
      } catch (error) {
        lastError = error;
        const isAuth = error instanceof AuthError;
        const status = isAuth ? error.status : undefined;
        const transient =
          !isAuth ||
          (status !== undefined && isTransientStatus(status)) ||
          error instanceof TypeError; // network failure
        if (!transient || attempt === maxRetries) {
          throw error;
        }
        const delay = retryBaseDelayMs * 2 ** attempt;
        await sleep(delay);
      }
    }
    throw lastError instanceof Error
      ? lastError
      : new AuthError(`${label} failed`, { code: 'session_unavailable', cause: lastError });
  }

  async function fetchChallenge(): Promise<ChallengeResponse> {
    const url = joinUrl(gatewayUrl, '/session/challenge');
    let response: Response;
    try {
      response = await fetchImpl(url, {
        method: 'POST',
        headers: baseHeaders(),
        body: JSON.stringify({ agent: signer.id ?? null }),
      });
    } catch (error) {
      throw new AuthError('Failed to reach gateway challenge endpoint', {
        code: 'challenge_failed',
        cause: error,
      });
    }
    const body = await readJsonSafe(response);
    if (!response.ok) {
      const message = extractErrorMessage(body, `Challenge request failed with status ${response.status}`);
      throw new AuthError(message, {
        code: response.status === 401 || response.status === 403 ? 'challenge_failed' : 'session_unavailable',
        status: response.status,
        cause: body,
      });
    }
    if (!body || typeof body !== 'object') {
      throw new AuthError('Gateway returned an invalid challenge response', {
        code: 'challenge_failed',
      });
    }
    const record = body as Record<string, unknown>;
    const challenge =
      typeof record.challenge === 'string'
        ? record.challenge
        : typeof record.payload === 'string'
          ? record.payload
          : typeof record.nonce === 'string'
            ? record.nonce
            : null;
    if (!challenge) {
      throw new AuthError('Gateway challenge response did not include a challenge', {
        code: 'challenge_failed',
      });
    }
    return {
      challenge,
      challengeId:
        typeof record.challengeId === 'string'
          ? record.challengeId
          : typeof record.id === 'string'
            ? record.id
            : undefined,
      expiresAt: record.expiresAt as number | string | undefined,
    };
  }

  async function exchangeToken(challenge: ChallengeResponse): Promise<{ token: string; expiresAt: number }> {
    let signature: string;
    try {
      signature = await signer.sign(challenge.challenge);
    } catch (error) {
      throw new AuthError('Failed to sign gateway challenge', {
        code: 'signature_failed',
        cause: error,
      });
    }
    if (typeof signature !== 'string' || signature.length === 0) {
      throw new AuthError('Signer returned an empty signature', { code: 'signature_failed' });
    }

    const url = joinUrl(gatewayUrl, '/session/token');
    let response: Response;
    try {
      response = await fetchImpl(url, {
        method: 'POST',
        headers: baseHeaders(),
        body: JSON.stringify({
          challenge: challenge.challenge,
          challengeId: challenge.challengeId,
          signature,
          agent: signer.id ?? null,
        }),
      });
    } catch (error) {
      throw new AuthError('Failed to reach gateway token endpoint', {
        code: 'token_exchange_failed',
        cause: error,
      });
    }
    const body = await readJsonSafe(response);
    if (!response.ok) {
      const message = extractErrorMessage(body, `Token exchange failed with status ${response.status}`);
      throw new AuthError(message, {
        code: classifyAuthFailure(response.status, message),
        status: response.status,
        cause: body,
      });
    }
    if (!body || typeof body !== 'object') {
      throw new AuthError('Gateway returned an invalid token response', {
        code: 'token_exchange_failed',
      });
    }
    const record = body as TokenResponse;
    const newToken = record.token ?? record.accessToken ?? record.sessionToken;
    if (typeof newToken !== 'string' || newToken.length === 0) {
      throw new AuthError('Gateway token response did not include a token', {
        code: 'token_exchange_failed',
      });
    }
    const now = Date.now();
    let newExpiry: number;
    if (record.expiresAt !== undefined) {
      newExpiry = parseExpiry(record.expiresAt, now + 5 * 60_000);
    } else if (record.expiresIn !== undefined) {
      const expiresIn = parseExpiry(record.expiresIn, 300);
      // expiresIn is a duration; parseExpiry treats small numbers as seconds.
      newExpiry = now + (expiresIn - now > 0 ? expiresIn - now : expiresIn);
    } else {
      newExpiry = now + 5 * 60_000;
    }
    return { token: newToken, expiresAt: newExpiry };
  }

  async function performRefresh(): Promise<string> {
    if (closed) {
      throw new AuthError('Agent session has been closed', { code: 'session_unavailable' });
    }
    const challenge = await withRetry(fetchChallenge, 'Gateway challenge');
    const result = await withRetry(() => exchangeToken(challenge), 'Gateway token exchange');
    if (closed) {
      throw new AuthError('Agent session has been closed', { code: 'session_unavailable' });
    }
    token = result.token;
    expiresAt = result.expiresAt;
    onToken?.(token, expiresAt);
    scheduleRefresh();
    return token;
  }

  function refreshInternal(): Promise<string> {
    if (inflight) return inflight;
    inflight = performRefresh().finally(() => {
      inflight = null;
    });
    return inflight;
  }

  function needsRefresh(): boolean {
    if (token === null || expiresAt === null) return true;
    return Date.now() >= expiresAt - refreshSkewMs;
  }

  async function getToken(): Promise<string> {
    if (closed) {
      throw new AuthError('Agent session has been closed', { code: 'session_unavailable' });
    }
    if (token !== null && expiresAt !== null && Date.now() < expiresAt - refreshSkewMs) {
      return token;
    }
    if (token !== null && expiresAt !== null && Date.now() < expiresAt) {
      // Still valid but inside the skew window: try to refresh, fall back to current token.
      try {
        return await refreshInternal();
      } catch (error) {
        if (error instanceof AuthError && (error.code === 'session_expired' || error.code === 'session_revoked')) {
          throw error;
        }
        if (Date.now() < expiresAt) return token;
        throw error;
      }
    }
    return refreshInternal();
  }

  async function refresh(): Promise<string> {
    if (closed) {
      throw new AuthError('Agent session has been closed', { code: 'session_unavailable' });
    }
    return refreshInternal();
  }

  function close(): void {
    if (closed) return;
    closed = true;
    clearTimer();
    token = null;
    expiresAt = null;
    onClose?.();
  }

  return {
    getToken,
    refresh,
    close,
    get closed() {
      return closed;
    },
    get expiresAt() {
      return expiresAt;
    },
  };
}

export interface PaidFetchOptions {
  /** Base URL of the gateway that serves paid routes. */
  gatewayUrl?: string;
  /** Optional agent session used to authenticate paid calls. */
  session?: AgentSession;
  /** Optional signer; when provided without a session, a session is created automatically. */
  signer?: AgentSigner;
  /** Optional fetch implementation (defaults to globalThis.fetch). */
  fetch?: typeof fetch;
  /** Optional extra headers attached to every request. */
  headers?: Record<string, string>;
  /** Optional session options used when creating a session from a signer. */
  sessionOptions?: Omit<AgentSessionOptions, 'signer' | 'gatewayUrl' | 'fetch' | 'headers'>;
}

export type PaidFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

/**
 * Creates a fetch wrapper that automatically attaches the agent session token
 * to paid gateway calls and refreshes it before expiry.
 */
export function createPaidFetch(options: PaidFetchOptions = {}): PaidFetch {
  const fetchImpl: typeof fetch = options.fetch ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    throw new AuthError('No fetch implementation available for createPaidFetch', {
      code: 'auth_error',
    });
  }

  let session = options.session;
  if (!session && options.signer) {
    if (!options.gatewayUrl) {
      throw new AuthError('createPaidFetch requires a gatewayUrl when creating a session from a signer', {
        code: 'auth_error',
      });
    }
    session = createAgentSession({
      signer: options.signer,
      gatewayUrl: options.gatewayUrl,
      fetch: fetchImpl,
      headers: options.headers,
      ...(options.sessionOptions ?? {}),
    });
  }

  const paidFetch: PaidFetch = async (input, init) => {
    const requestHeaders = new Headers(init?.headers ?? undefined);
    if (options.headers) {
      for (const [key, value] of Object.entries(options.headers)) {
        if (!requestHeaders.has(key)) requestHeaders.set(key, value);
      }
    }

    if (session) {
      const token = await session.getToken();
      requestHeaders.set('authorization', `Bearer ${token}`);
    }

    const response = await fetchImpl(input, {
      ...init,
      headers: requestHeaders,
    });

    if (session && (response.status === 401 || response.status === 403)) {
      // Attempt a single forced refresh and retry the request.
      let refreshed: string | null = null;
      try {
        refreshed = await session.refresh();
      } catch (error) {
        if (error instanceof AuthError) throw error;
        throw new AuthError('Failed to refresh agent session after unauthorized response', {
          code: 'session_expired',
          status: response.status,
          cause: error,
        });
      }
      const retryHeaders = new Headers(init?.headers ?? undefined);
      if (options.headers) {
        for (const [key, value] of Object.entries(options.headers)) {
          if (!retryHeaders.has(key)) retryHeaders.set(key, value);
        }
      }
      retryHeaders.set('authorization', `Bearer ${refreshed}`);
      const retryResponse = await fetchImpl(input, {
        ...init,
        headers: retryHeaders,
      });
      if (retryResponse.status === 401 || retryResponse.status === 403) {
        const body = await readJsonSafe(retryResponse.clone());
        const message = extractErrorMessage(body, 'Gateway rejected the agent session');
        throw new AuthError(message, {
          code: classifyAuthFailure(retryResponse.status, message),
          status: retryResponse.status,
          cause: body,
        });
      }
      return retryResponse;
    }

    return response;
  };

  return paidFetch;
}