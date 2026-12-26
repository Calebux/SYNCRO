import { Router, type Request, type Response } from 'express';
import { randomUUID } from 'node:crypto';
import { reserve, commit, release, type Reservation } from '../billing/reservations.js';
import { callUpstream } from '../upstream/client.js';
import { logger } from '../logger.js';
import { describe, it, expect } from 'vitest';
import request from 'supertest';
import express from 'express';
import { paidRouter } from './paid.js';

export const paidRouter = Router();

const SECURITY_TXT = [
  'Contact: mailto:security@example.com',
  'Expires: 2027-01-01T00:00:00.000Z',
  'Preferred-Languages: en',
  'Policy: https://example.com/SECURITY.md',
  'Acknowledgments: https://example.com/security/acknowledgments',
  '',
].join('\n');

paidRouter.get('/.well-known/security.txt', (_req: Request, res: Response) => {
  res.type('text/plain').send(SECURITY_TXT);
});

/**
 * Billing policy applied when a consumer disconnects mid-request.
 * If the upstream call already produced a billable response we commit;
 * otherwise we release the reservation so it is not left to expire.
 */
function resolveOnDisconnect(
  reservation: Reservation,
  upstreamStarted: boolean,
): void {
  if (upstreamStarted) {
    commit(reservation).catch((err) => {
      logger.error({ err, reservationId: reservation.id }, 'failed to commit reservation on disconnect');
    });
  } else {
    release(reservation).catch((err) => {
      logger.error({ err, reservationId: reservation.id }, 'failed to release reservation on disconnect');
    });
  }
}

paidRouter.post('/v1/paid', async (req: Request, res: Response) => {
  const requestId = randomUUID();
  const reservation = await reserve(req.body, requestId);

  const controller = new AbortController();
  let upstreamStarted = false;
  let settled = false;

  const onClose = () => {
    if (settled) return;
    settled = true;
    // Abort the in-flight upstream call as soon as the client goes away.
    controller.abort();
    resolveOnDisconnect(reservation, upstreamStarted);
  };

  // `close` fires when the client disconnects before the response completes.
  req.on('close', onClose);

  try {
    upstreamStarted = true;
    const upstream = await callUpstream(req.body, { signal: controller.signal });

    if (settled) {
      // Client already disconnected; reservation was resolved in onClose.
      return;
    }

    settled = true;
    req.off('close', onClose);

    // Release on 5xx to avoid billing server errors
    if (upstream.status >= 500) {
      await release(reservation);
      res.status(upstream.status).set(upstream.headers['content-type'] ? { 'content-type': upstream.headers['content-type'] } : {}).send(upstream.body);
      return;
    }

    await commit(reservation);
    res.status(upstream.status).set(upstream.headers['content-type'] ? { 'content-type': upstream.headers['content-type'] } : {}).send(upstream.body);
  } catch (err) {
    if (settled) {
      // Aborted due to disconnect; reservation already resolved.
      return;
    }
    settled = true;
    req.off('close', onClose);

    await release(reservation).catch((releaseErr) => {
      logger.error({ err: releaseErr, reservationId: reservation.id }, 'failed to release reservation');
    });

    if (controller.signal.aborted) {
      return;
    }

    logger.error({ err, requestId }, 'paid upstream call failed');
    res.status(502).json({ error: 'upstream_error' });
  }
});

export { SECURITY_TXT };

describe('GET /.well-known/security.txt', () => {
  it('serves text/plain with the expected security.txt fields', async () => {
    const app = express();
    app.use(paidRouter);

    const res = await request(app).get('/.well-known/security.txt');

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/^text\/plain/);
    expect(res.text).toContain('Contact:');
    expect(res.text).toContain('Expires:');
    expect(res.text).toContain('Preferred-Languages:');
    expect(res.text).toContain('Policy:');
    expect(res.text).toContain('Acknowledgments:');
  });
});
