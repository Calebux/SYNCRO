import express from 'express';
import request from 'supertest';
import { Keypair } from '@stellar/stellar-sdk';

jest.mock('../src/config/logger', () => ({
  __esModule: true,
  default: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));

import logger from '../src/config/logger';
import v3GatewayRouter from '../src/routes/v3-gateway';
import { sendProviderError } from '../src/errors/provider-error-response';
import { V3GatewayService } from '../src/v3/gateway-service';
import { PaidCallRequestError, ProviderNotFoundError } from '../src/v3/types';

// Internal text that must never reach a client.
const INTERNAL_SECRET = 'supabase: connection refused postgres://user:pass@host/db';

function fakeResponse() {
  const res: any = {};
  res.status = jest.fn(() => res);
  res.json = jest.fn(() => res);
  return res;
}

describe('sendProviderError', () => {
  beforeEach(() => jest.clearAllMocks());

  it('maps ProviderNotFoundError to 404 PROVIDER_NOT_FOUND', () => {
    const res = fakeResponse();
    sendProviderError(res, new ProviderNotFoundError());
    expect(res.status).toHaveBeenCalledWith(404);
    expect(res.json).toHaveBeenCalledWith({ code: 'PROVIDER_NOT_FOUND', error: 'provider not found' });
  });

  it('keeps ProviderNotFoundError a GATEWAY_BAD_REQUEST on the paid-call path', () => {
    expect(new ProviderNotFoundError()).toBeInstanceOf(PaidCallRequestError);
  });

  it('maps an unknown error to 500 PROVIDER_INTERNAL with a request id and logs the real message', () => {
    const res = fakeResponse();
    sendProviderError(res, new Error(INTERNAL_SECRET));

    expect(res.status).toHaveBeenCalledWith(500);
    const body = res.json.mock.calls[0][0];
    expect(body.code).toBe('PROVIDER_INTERNAL');
    expect(body.error).toBe('internal error');
    expect(typeof body.requestId).toBe('string');
    expect(body.requestId.length).toBeGreaterThan(0);
    expect(JSON.stringify(body)).not.toContain(INTERNAL_SECRET);

    expect(logger.error).toHaveBeenCalledWith(
      'provider route failed',
      expect.objectContaining({
        requestId: body.requestId,
        err: expect.objectContaining({ message: INTERNAL_SECRET }),
      }),
    );
  });

  it('treats a plain Error saying "provider not found" as unclassified', () => {
    const res = fakeResponse();
    sendProviderError(res, new Error('provider not found'));
    expect(res.status).toHaveBeenCalledWith(500);
  });
});

describe('provider read routes use typed errors', () => {
  beforeEach(() => {
    process.env.ENABLE_TESTNET_ACTIONS = 'true';
    process.env.STELLAR_NETWORK = 'testnet';
  });

  afterEach(() => jest.restoreAllMocks());

  function buildApp() {
    const app = express();
    app.use(express.json());
    app.use('/api/v3', v3GatewayRouter);
    return app;
  }

  async function registerProvider(app: express.Express) {
    const res = await request(app).post('/api/v3/providers').send({
      identity: 'provider-errors',
      payoutAddress: Keypair.random().publicKey(),
      upstreamBaseUrl: 'https://provider.example',
      agreementTerms: 'tos:v1',
      mode: 'staging',
    });
    return {
      providerId: res.body.data.providerId as string,
      providerSecret: res.body.data.providerSecret as string,
    };
  }

  const readRoutes: Array<[string, keyof V3GatewayService, string]> = [
    ['GET provider', 'readProvider', ''],
    ['GET routes', 'listRoutes', '/routes'],
    ['GET rate-cards', 'listRateCards', '/rate-cards'],
    ['GET settlements', 'listSettlements', '/settlements'],
    ['GET revenue', 'revenue', '/revenue'],
  ];

  it.each(readRoutes)('%s returns 500 PROVIDER_INTERNAL without echoing the internal message', async (_name, method, suffix) => {
    const app = buildApp();
    const { providerId, providerSecret } = await registerProvider(app);
    jest.spyOn(V3GatewayService.prototype, method as any).mockImplementation(() => {
      throw new Error(INTERNAL_SECRET);
    });

    const res = await request(app)
      .get(`/api/v3/providers/${providerId}${suffix}`)
      .set('x-provider-key', providerSecret);

    expect(res.status).toBe(500);
    expect(res.body.code).toBe('PROVIDER_INTERNAL');
    expect(typeof res.body.requestId).toBe('string');
    expect(JSON.stringify(res.body)).not.toContain(INTERNAL_SECRET);
  });

  it.each(readRoutes)('%s returns 404 PROVIDER_NOT_FOUND', async (_name, method, suffix) => {
    const app = buildApp();
    const { providerId, providerSecret } = await registerProvider(app);
    jest.spyOn(V3GatewayService.prototype, method as any).mockImplementation(() => {
      throw new ProviderNotFoundError();
    });

    const res = await request(app)
      .get(`/api/v3/providers/${providerId}${suffix}`)
      .set('x-provider-key', providerSecret);

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ code: 'PROVIDER_NOT_FOUND', error: 'provider not found' });
  });
});
