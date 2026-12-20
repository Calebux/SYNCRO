import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createServer, type Server, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  createPaidFetch,
  createAxiosPaidAdapter,
  createKyPaidAdapter,
  createUndiciPaidAdapter,
  type PaidReceipt,
  type PaidFetch,
} from '../src/index';
import { createTestKit, type TestKit } from './test-kit';

interface PaidResponseMetadata {
  receipt: PaidReceipt | null;
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

describe('paid-request adapters', () => {
  let kit: TestKit;
  let server: Server;
  let baseUrl: string;
  let lastRequest: { method: string; url: string; body: string; headers: Record<string, string | string[] | undefined> } | null;

  beforeEach(async () => {
    kit = await createTestKit();
    lastRequest = null;

    server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      const body = await readBody(req);
      lastRequest = {
        method: req.method ?? 'GET',
        url: req.url ?? '/',
        body,
        headers: req.headers,
      };

      if (req.url === '/paid') {
        const receipt = await kit.issueReceipt({
          amount: '1000',
          currency: 'USD',
          resource: `${baseUrl}/paid`,
        });
        res.writeHead(200, {
          'content-type': 'application/json',
          'x-paid-receipt': receipt.header,
        });
        res.end(JSON.stringify({ ok: true, paid: true }));
        return;
      }

      if (req.url === '/unpaid') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, paid: false }));
        return;
      }

      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
    await kit.close();
  });

  describe('createPaidFetch delegation', () => {
    it('each adapter delegates to createPaidFetch', async () => {
      const calls: Array<{ url: string; init?: RequestInit }> = [];
      const baseFetch: PaidFetch = async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        calls.push({ url, init });
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      };

      const paidFetch = createPaidFetch({
        fetch: baseFetch,
        wallet: kit.wallet,
      });

      const axiosAdapter = createAxiosPaidAdapter({ paidFetch });
      const kyAdapter = createKyPaidAdapter({ paidFetch });
      const undiciAdapter = createUndiciPaidAdapter({ paidFetch });

      await axiosAdapter.request({ method: 'GET', url: `${baseUrl}/paid` });
      await kyAdapter.request(`${baseUrl}/paid`, { method: 'GET' });
      await undiciAdapter.request(`${baseUrl}/paid`, { method: 'GET' });

      expect(calls).toHaveLength(3);
      expect(calls.map((c) => c.url)).toEqual([
        `${baseUrl}/paid`,
        `${baseUrl}/paid`,
        `${baseUrl}/paid`,
      ]);
    });
  });

  describe('axios adapter', () => {
    it('returns the response and exposes the decoded receipt in response metadata', async () => {
      const paidFetch = createPaidFetch({ wallet: kit.wallet });
      const adapter = createAxiosPaidAdapter({ paidFetch });

      const response = await adapter.request<{ ok: boolean; paid: boolean }>({
        method: 'GET',
        url: `${baseUrl}/paid`,
      });

      expect(response.status).toBe(200);
      expect(response.data).toEqual({ ok: true, paid: true });

      const metadata = response.metadata as PaidResponseMetadata;
      expect(metadata).toBeTruthy();
      expect(metadata.receipt).not.toBeNull();
      expect(metadata.receipt?.amount).toBe('1000');
      expect(metadata.receipt?.currency).toBe('USD');
      expect(metadata.receipt?.resource).toBe(`${baseUrl}/paid`);
    });

    it('sets metadata receipt to null when no receipt header is present', async () => {
      const paidFetch = createPaidFetch({ wallet: kit.wallet });
      const adapter = createAxiosPaidAdapter({ paidFetch });

      const response = await adapter.request<{ ok: boolean; paid: boolean }>({
        method: 'GET',
        url: `${baseUrl}/unpaid`,
      });

      expect(response.status).toBe(200);
      expect(response.data).toEqual({ ok: true, paid: false });

      const metadata = response.metadata as PaidResponseMetadata;
      expect(metadata).toBeTruthy();
      expect(metadata.receipt).toBeNull();
    });
  });

  describe('ky adapter', () => {
    it('returns the response and exposes the decoded receipt in response metadata', async () => {
      const paidFetch = createPaidFetch({ wallet: kit.wallet });
      const adapter = createKyPaidAdapter({ paidFetch });

      const response = await adapter.request<{ ok: boolean; paid: boolean }>(
        `${baseUrl}/paid`,
        { method: 'GET' },
      );

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ ok: true, paid: true });

      const metadata = response.metadata as PaidResponseMetadata;
      expect(metadata).toBeTruthy();
      expect(metadata.receipt).not.toBeNull();
      expect(metadata.receipt?.amount).toBe('1000');
      expect(metadata.receipt?.currency).toBe('USD');
      expect(metadata.receipt?.resource).toBe(`${baseUrl}/paid`);
    });

    it('sets metadata receipt to null when no receipt header is present', async () => {
      const paidFetch = createPaidFetch({ wallet: kit.wallet });
      const adapter = createKyPaidAdapter({ paidFetch });

      const response = await adapter.request<{ ok: boolean; paid: boolean }>(
        `${baseUrl}/unpaid`,
        { method: 'GET' },
      );

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ ok: true, paid: false });

      const metadata = response.metadata as PaidResponseMetadata;
      expect(metadata).toBeTruthy();
      expect(metadata.receipt).toBeNull();
    });
  });

  describe('undici adapter', () => {
    it('returns the response and exposes the decoded receipt in response metadata', async () => {
      const paidFetch = createPaidFetch({ wallet: kit.wallet });
      const adapter = createUndiciPaidAdapter({ paidFetch });

      const response = await adapter.request(`${baseUrl}/paid`, { method: 'GET' });

      expect(response.statusCode).toBe(200);
      expect(await response.body.json()).toEqual({ ok: true, paid: true });

      const metadata = response.metadata as PaidResponseMetadata;
      expect(metadata).toBeTruthy();
      expect(metadata.receipt).not.toBeNull();
      expect(metadata.receipt?.amount).toBe('1000');
      expect(metadata.receipt?.currency).toBe('USD');
      expect(metadata.receipt?.resource).toBe(`${baseUrl}/paid`);
    });

    it('sets metadata receipt to null when no receipt header is present', async () => {
      const paidFetch = createPaidFetch({ wallet: kit.wallet });
      const adapter = createUndiciPaidAdapter({ paidFetch });

      const response = await adapter.request(`${baseUrl}/unpaid`, { method: 'GET' });

      expect(response.statusCode).toBe(200);
      expect(await response.body.json()).toEqual({ ok: true, paid: false });

      const metadata = response.metadata as PaidResponseMetadata;
      expect(metadata).toBeTruthy();
      expect(metadata.receipt).toBeNull();
    });
  });
});