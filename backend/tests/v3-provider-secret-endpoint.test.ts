import { describe, it, expect, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import { Keypair } from '@stellar/stellar-sdk';
import v3GatewayRouter from '../src/routes/v3-gateway';

describe('v3 provider key rotation endpoint (#1974)', () => {
  beforeEach(() => {
    process.env.ENABLE_TESTNET_ACTIONS = 'true';
    process.env.STELLAR_NETWORK = 'testnet';
  });

  function buildApp() {
    const app = express();
    app.use(express.json());
    app.use('/api/v3', v3GatewayRouter);
    return app;
  }

  async function register(app: express.Express) {
    const kp = Keypair.random();
    const res = await request(app)
      .post('/api/v3/providers')
      .send({
        identity: 'rotation-provider',
        payoutAddress: kp.publicKey(),
        // A public IP literal passes the SSRF guard without a DNS lookup.
        upstreamBaseUrl: 'https://8.8.8.8',
        agreementTerms: 'tos:v1',
        mode: 'staging',
      })
      .expect(201);
    return {
      providerId: res.body.data.providerId as string,
      providerSecret: res.body.data.providerSecret as string,
    };
  }

  it('returns the secret only once at registration and never stores it in the clear', async () => {
    const app = buildApp();
    const { providerId, providerSecret } = await register(app);

    expect(providerSecret).toMatch(/^provk_/);

    // A read of the provider must never echo a secret or a secret hash.
    const readRes = await request(app)
      .get(`/api/v3/providers/${providerId}`)
      .set('x-provider-key', providerSecret)
      .expect(200);
    expect(readRes.body.data.providerSecret).toBeUndefined();
    expect(readRes.body.data.secretCredentials).toBeUndefined();
    expect(JSON.stringify(readRes.body.data)).not.toContain('secretHash');
  });

  it('issues a new key once and keeps the old key valid during grace', async () => {
    const app = buildApp();
    const { providerId, providerSecret } = await register(app);

    const rotateRes = await request(app)
      .post(`/api/v3/providers/${providerId}/rotate-secret`)
      .set('x-provider-key', providerSecret)
      .expect(201);

    const newSecret = rotateRes.body.data.providerSecret as string;
    expect(newSecret).toBeTruthy();
    expect(newSecret).not.toBe(providerSecret);
    // The response must not leak stored credential material.
    expect(rotateRes.body.data.secretCredentials).toBeUndefined();
    expect(JSON.stringify(rotateRes.body.data)).not.toContain('secretHash');

    // New key authenticates; old key still works inside the default grace window.
    await request(app)
      .get(`/api/v3/providers/${providerId}`)
      .set('x-provider-key', newSecret)
      .expect(200);
    await request(app)
      .get(`/api/v3/providers/${providerId}`)
      .set('x-provider-key', providerSecret)
      .expect(200);
  });

  it('rejects rotation without a key or from another provider', async () => {
    const app = buildApp();
    const { providerId } = await register(app);
    const other = await register(app);

    await request(app)
      .post(`/api/v3/providers/${providerId}/rotate-secret`)
      .expect(401);

    await request(app)
      .post(`/api/v3/providers/${providerId}/rotate-secret`)
      .set('x-provider-key', other.providerSecret)
      .expect(403);
  });
});
