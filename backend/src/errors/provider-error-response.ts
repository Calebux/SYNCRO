import { randomUUID } from 'node:crypto';
import type { Response } from 'express';
import logger from '../config/logger';
import { getRequestId } from '../middleware/requestContext';
import { ProviderNotFoundError } from '../v3/types';

/**
 * Stable error codes returned by provider-scoped routes. Clients branch on
 * `code`; `error` is a fixed public message and never internal error text.
 *
 * - `PROVIDER_NOT_FOUND` (404): the `:providerId` in the route does not exist.
 * - `PROVIDER_INTERNAL`  (500): anything unclassified. The response carries a
 *   `requestId`; the real message is logged server-side under the same id.
 */
export type ProviderErrorCode = 'PROVIDER_NOT_FOUND' | 'PROVIDER_INTERNAL';

export interface PublicProviderError {
  code: ProviderErrorCode;
  error: string;
  requestId?: string;
}

/**
 * Write a provider-route error to `res`. Typed errors map to their stable code;
 * unknown errors become a 500 with a request id and are logged with the real
 * message, which never reaches the client.
 */
export function sendProviderError(res: Response, error: unknown): Response {
  if (error instanceof ProviderNotFoundError) {
    const body: PublicProviderError = { code: 'PROVIDER_NOT_FOUND', error: 'provider not found' };
    return res.status(404).json(body);
  }

  // Fall back to a fresh id when no request context is active so the client
  // always has an id that matches the server-side log line.
  const requestId = getRequestId() ?? randomUUID();
  logger.error('provider route failed', {
    code: 'PROVIDER_INTERNAL',
    requestId,
    err: {
      message:
        error instanceof Error ? error.message : typeof error === 'string' ? error : 'non-error thrown',
      name: error instanceof Error ? error.name : typeof error,
    },
  });

  const body: PublicProviderError = {
    code: 'PROVIDER_INTERNAL',
    error: 'internal error',
    requestId,
  };
  return res.status(500).json(body);
}
