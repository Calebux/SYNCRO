import { createPaidFetch } from './paid-fetch';
import type {
  PaidFetch,
  PaidFetchOptions,
  PaidResponseMetadata,
} from './paid-fetch';

/**
 * Shared options for the paid-request adapters.
 *
 * Every adapter delegates all payment handling to the `createPaidFetch` core;
 * these options are forwarded to it verbatim.
 */
export type PaidRequestAdapterOptions = PaidFetchOptions;

/**
 * Metadata attached to adapter responses. Mirrors `PaidResponseMetadata` so
 * consumers can read receipts from a single, stable shape regardless of the
 * underlying HTTP client.
 */
export type PaidAdapterResponseMetadata = PaidResponseMetadata;

/**
 * Minimal shape of an axios request config. Only the fields the adapter needs
 * are declared so that this module does not depend on axios at runtime.
 */
export interface AxiosLikeRequestConfig {
  url?: string;
  method?: string;
  baseURL?: string;
  headers?: Record<string, string | number | boolean | undefined | null> | {
    get?(name: string): string | null | undefined;
    toJSON?(): Record<string, string>;
  };
  params?: Record<string, unknown>;
  data?: unknown;
  signal?: AbortSignal;
  metadata?: Record<string, unknown>;
  [key: string]: unknown;
}

/**
 * Minimal shape of an axios response. The receipt metadata is attached both on
 * `config.metadata` and on a top-level `receipt` field for convenience.
 */
export interface AxiosLikeResponse<T = unknown> {
  data: T;
  status: number;
  statusText: string;
  headers: Record<string, string>;
  config: AxiosLikeRequestConfig;
  request?: unknown;
  receipt?: PaidAdapterResponseMetadata;
  metadata?: PaidAdapterResponseMetadata;
}

export interface AxiosPaidInterceptors {
  request: (config: AxiosLikeRequestConfig) => Promise<AxiosLikeRequestConfig>;
  response: <T = unknown>(
    response: AxiosLikeResponse<T>,
  ) => Promise<AxiosLikeResponse<T>>;
}

function normalizeHeaders(
  headers: AxiosLikeRequestConfig['headers'],
): Headers {
  const result = new Headers();
  if (!headers) return result;

  if (typeof (headers as { toJSON?: () => Record<string, string> }).toJSON === 'function') {
    const json = (headers as { toJSON: () => Record<string, string> }).toJSON();
    for (const [key, value] of Object.entries(json)) {
      if (value !== undefined && value !== null) result.set(key, String(value));
    }
    return result;
  }

  for (const [key, value] of Object.entries(headers)) {
    if (value !== undefined && value !== null) result.set(key, String(value));
  }
  return result;
}

function buildUrl(config: AxiosLikeRequestConfig): string {
  let url = config.url ?? '';
  if (config.baseURL && !/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) {
    const base = config.baseURL.endsWith('/')
      ? config.baseURL.slice(0, -1)
      : config.baseURL;
    const path = url.startsWith('/') ? url : `/${url}`;
    url = `${base}${path}`;
  }
  if (config.params) {
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(config.params)) {
      if (value === undefined || value === null) continue;
      if (Array.isArray(value)) {
        for (const item of value) search.append(key, String(item));
      } else {
        search.append(key, String(value));
      }
    }
    const query = search.toString();
    if (query) url += (url.includes('?') ? '&' : '?') + query;
  }
  return url;
}

function serializeBody(data: unknown, headers: Headers): BodyInit | undefined {
  if (data === undefined || data === null) return undefined;
  if (
    typeof data === 'string' ||
    data instanceof ArrayBuffer ||
    ArrayBuffer.isView(data) ||
    (typeof Blob !== 'undefined' && data instanceof Blob) ||
    (typeof FormData !== 'undefined' && data instanceof FormData) ||
    (typeof URLSearchParams !== 'undefined' && data instanceof URLSearchParams) ||
    (typeof ReadableStream !== 'undefined' && data instanceof ReadableStream)
  ) {
    return data as BodyInit;
  }
  if (!headers.has('content-type')) {
    headers.set('content-type', 'application/json');
  }
  return JSON.stringify(data);
}

function toFetchRequest(config: AxiosLikeRequestConfig): Request {
  const headers = normalizeHeaders(config.headers);
  const method = (config.method ?? 'GET').toUpperCase();
  const body =
    method === 'GET' || method === 'HEAD'
      ? undefined
      : serializeBody(config.data, headers);

  return new Request(buildUrl(config), {
    method,
    headers,
    body,
    signal: config.signal,
  });
}

function headersToRecord(headers: Headers): Record<string, string> {
  const record: Record<string, string> = {};
  headers.forEach((value, key) => {
    record[key] = value;
  });
  return record;
}

async function parseResponseBody(response: Response): Promise<unknown> {
  const contentType = response.headers.get('content-type') ?? '';
  if (contentType.includes('application/json')) {
    try {
      return await response.json();
    } catch {
      return undefined;
    }
  }
  if (contentType.startsWith('text/')) {
    return response.text();
  }
  if (response.status === 204 || response.status === 205) {
    return undefined;
  }
  return response.arrayBuffer();
}

/**
 * Create axios request/response interceptors that route requests through the
 * paid fetch core.
 *
 * Usage:
 * ```ts
 * const { request, response } = createAxiosPaidInterceptors(options);
 * axios.interceptors.request.use(request);
 * axios.interceptors.response.use(response);
 * ```
 *
 * The receipt metadata is attached to `response.config.metadata` and also
 * exposed as `response.receipt`.
 */
export function createAxiosPaidInterceptors(
  options: PaidRequestAdapterOptions,
): AxiosPaidInterceptors {
  const paidFetch: PaidFetch = createPaidFetch(options);

  const request = async (
    config: AxiosLikeRequestConfig,
  ): Promise<AxiosLikeRequestConfig> => {
    const fetchRequest = toFetchRequest(config);
    const response = await paidFetch(fetchRequest);

    const metadata = response.metadata;
    const data = await parseResponseBody(response);

    const axiosResponse: AxiosLikeResponse = {
      data,
      status: response.status,
      statusText: response.statusText,
      headers: headersToRecord(response.headers),
      config: {
        ...config,
        metadata: {
          ...(config.metadata ?? {}),
          ...(metadata ? { paid: metadata } : {}),
        },
      },
      receipt: metadata,
      metadata,
    };

    // Attach the already-resolved response so the response interceptor can
    // pass it straight through without re-issuing the request.
    (config as { __paidResponse?: AxiosLikeResponse }).__paidResponse =
      axiosResponse;
    return config;
  };

  const response = async <T = unknown>(
    axiosResponse: AxiosLikeResponse<T>,
  ): Promise<AxiosLikeResponse<T>> => {
    const config = axiosResponse.config as AxiosLikeRequestConfig & {
      __paidResponse?: AxiosLikeResponse<T>;
    };
    const resolved = config.__paidResponse as AxiosLikeResponse<T> | undefined;
    if (resolved) {
      delete config.__paidResponse;
      return resolved;
    }
    return axiosResponse;
  };

  return { request, response };
}

/**
 * Minimal ky-compatible fetch signature. ky accepts any `fetch`-compatible
 * function, so the adapter simply returns a `PaidFetch`.
 */
export type KyCompatibleFetch = PaidFetch;

/**
 * Create a ky-compatible `fetch` function that routes every request through
 * the paid fetch core.
 *
 * Usage:
 * ```ts
 * const kyInstance = ky.create({ fetch: createKyPaidAdapter(options) });
 * ```
 *
 * Receipt metadata is available on the ky response via `response.metadata`
 * (ky exposes the underlying fetch response metadata through its hooks).
 */
export function createKyPaidAdapter(
  options: PaidRequestAdapterOptions,
): KyCompatibleFetch {
  const paidFetch = createPaidFetch(options);

  const adapter: KyCompatibleFetch = async (input, init) => {
    const response = await paidFetch(input, init);
    return response;
  };

  return adapter;
}

/**
 * Minimal undici request options shape used by the dispatcher adapter.
 */
export interface UndiciLikeRequestOptions {
  origin?: string;
  path?: string;
  method?: string;
  headers?: Record<string, string | string[] | undefined> | Headers;
  body?: unknown;
  signal?: AbortSignal;
  [key: string]: unknown;
}

/**
 * Minimal undici dispatcher shape. Only `dispatch` and `request` are exposed,
 * which is enough for undici's `Agent`/`Dispatcher` contract used by `fetch`
 * and `request`.
 */
export interface UndiciLikeDispatcher {
  dispatch(
    options: UndiciLikeRequestOptions,
    handler: UndiciLikeDispatchHandler,
  ): boolean;
  request(
    options: UndiciLikeRequestOptions,
  ): Promise<UndiciLikeResponse>;
  close?(): Promise<void>;
}

export interface UndiciLikeDispatchHandler {
  onConnect?(abort: () => void): void;
  onHeaders?(
    statusCode: number,
    rawHeaders: string[],
    resume: () => void,
    statusText: string,
  ): boolean;
  onData?(chunk: Buffer): boolean;
  onComplete?(trailers: Record<string, string>): void;
  onError?(error: Error): void;
}

export interface UndiciLikeResponse {
  statusCode: number;
  statusText: string;
  headers: Record<string, string>;
  body: unknown;
  receipt?: PaidAdapterResponseMetadata;
  metadata?: PaidAdapterResponseMetadata;
}

function undiciOptionsToRequest(options: UndiciLikeRequestOptions): Request {
  const origin = options.origin ?? '';
  const path = options.path ?? '/';
  const url = origin ? `${origin}${path}` : path;

  const headers = new Headers();
  if (options.headers instanceof Headers) {
    options.headers.forEach((value, key) => headers.set(key, value));
  } else if (options.headers) {
    for (const [key, value] of Object.entries(options.headers)) {
      if (value === undefined) continue;
      if (Array.isArray(value)) {
        for (const item of value) headers.append(key, item);
      } else {
        headers.set(key, value);
      }
    }
  }

  const method = (options.method ?? 'GET').toUpperCase();
  const body =
    method === 'GET' || method === 'HEAD'
      ? undefined
      : serializeBody(options.body, headers);

  return new Request(url, {
    method,
    headers,
    body,
    signal: options.signal,
  });
}

/**
 * Create an undici dispatcher-like wrapper that routes requests through the
 * paid fetch core.
 *
 * Usage:
 * ```ts
 * const dispatcher = createUndiciPaidDispatcher(options);
 * const response = await dispatcher.request({ origin, path, method });
 * ```
 *
 * Receipt metadata is attached to the returned response as `receipt` and
 * `metadata`.
 */
export function createUndiciPaidDispatcher(
  options: PaidRequestAdapterOptions,
): UndiciLikeDispatcher {
  const paidFetch = createPaidFetch(options);

  const request = async (
    requestOptions: UndiciLikeRequestOptions,
  ): Promise<UndiciLikeResponse> => {
    const fetchRequest = undiciOptionsToRequest(requestOptions);
    const response = await paidFetch(fetchRequest);
    const body = await parseResponseBody(response);

    return {
      statusCode: response.status,
      statusText: response.statusText,
      headers: headersToRecord(response.headers),
      body,
      receipt: response.metadata,
      metadata: response.metadata,
    };
  };

  const dispatch = (
    requestOptions: UndiciLikeRequestOptions,
    handler: UndiciLikeDispatchHandler,
  ): boolean => {
    request(requestOptions)
      .then(async (response) => {
        const rawHeaders: string[] = [];
        for (const [key, value] of Object.entries(response.headers)) {
          rawHeaders.push(key, value);
        }
        handler.onHeaders?.(
          response.statusCode,
          rawHeaders,
          () => {},
          response.statusText,
        );
        if (response.body !== undefined && response.body !== null) {
          const chunk =
            typeof response.body === 'string'
              ? Buffer.from(response.body)
              : response.body instanceof ArrayBuffer
                ? Buffer.from(response.body)
                : ArrayBuffer.isView(response.body)
                  ? Buffer.from(
                      response.body.buffer,
                      response.body.byteOffset,
                      response.body.byteLength,
                    )
                  : Buffer.from(JSON.stringify(response.body));
          handler.onData?.(chunk);
        }
        handler.onComplete?.({});
      })
      .catch((error: Error) => {
        handler.onError?.(error);
      });

    return true;
  };

  return { dispatch, request };
}