import express from 'express';
import request from 'supertest';
import { createPublicKey, verify } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { createV3GatewayRouter } from '../src/routes/v3/gateway';
import { meteredRouteRegistry } from '../src/services/v3/metering-units';
import {
  baseUnitsToDecimalString,
  computeAssetAmount,
  multiplyToBaseUnits,
  receiptAmountToDecimal,
  resolveAssetDecimals,
  STELLAR_ASSET_DECIMALS,
} from '../src/v3/pricing';
import { receiptService } from '../src/v3/receipt-runtime';
import { GATEWAY_PROTOCOL_HEADERS } from '@syncro/shared/gateway-protocol';

const ASSET = 'USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN';
const originalContract = process.env.SOROBAN_CONTRACT_ADDRESS;
const originalNetwork = process.env.STELLAR_NETWORK;

function canonicalize(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalize(v)}`).join(',')}}`;
}

function createApp() {
  const app = express();
  app.use('/api/v3/gateway', createV3GatewayRouter());
  return app;
}

afterEach(() => {
  meteredRouteRegistry.clear();
  if (originalContract === undefined) delete process.env.SOROBAN_CONTRACT_ADDRESS;
  else process.env.SOROBAN_CONTRACT_ADDRESS = originalContract;
  if (originalNetwork === undefined) delete process.env.STELLAR_NETWORK;
  else process.env.STELLAR_NETWORK = originalNetwork;
});

/**
 * Golden table comparing gateway challenge amounts directly against rate-card
 * base-unit calculations (7 decimals for Stellar assets).
 */
const RATE_CARD_GOLDEN_CASES = [
  { routeId: 'proxy', unitPrice: 8, reservationBound: 1, expectedBaseUnits: '80000000', expectedAmount: '8' },
  { routeId: 'inference', unitPrice: 0.1, reservationBound: 100, expectedBaseUnits: '100000000', expectedAmount: '10' },
  { routeId: 'storage', unitPrice: 0.01, reservationBound: 1000, expectedBaseUnits: '100000000', expectedAmount: '10' },
  { routeId: 'compute', unitPrice: 0.5, reservationBound: 20, expectedBaseUnits: '100000000', expectedAmount: '10' },
  // Sub-cent cases that previously rounded to 0 with Math.round(x * 100) / 100
  { routeId: 'proxy', unitPrice: 0.0049, reservationBound: 1, expectedBaseUnits: '49000', expectedAmount: '0.0049' },
  { routeId: 'inference', unitPrice: 0.00001, reservationBound: 100, expectedBaseUnits: '10000', expectedAmount: '0.001' },
  { routeId: 'storage', unitPrice: 0.0000037, reservationBound: 10, expectedBaseUnits: '370', expectedAmount: '0.000037' },
  { routeId: 'compute', unitPrice: 0.0000001, reservationBound: 1, expectedBaseUnits: '1', expectedAmount: '0.0000001' },
] as const;

describe('Issue #1982: GET /api/v3/gateway/challenge exact base-unit amounts (golden tests)', () => {
  it('computes exact Stellar 7-decimal base-unit amounts shared by challenge, pricing, and receipts', () => {
    expect(STELLAR_ASSET_DECIMALS).toBe(7);
    expect(resolveAssetDecimals(ASSET)).toBe(7);
    expect(resolveAssetDecimals('XLM:native')).toBe(7);

    for (const tc of RATE_CARD_GOLDEN_CASES) {
      const baseUnits = multiplyToBaseUnits(tc.reservationBound, tc.unitPrice, STELLAR_ASSET_DECIMALS);
      expect(baseUnits.toString()).toBe(tc.expectedBaseUnits);
      expect(baseUnitsToDecimalString(baseUnits, STELLAR_ASSET_DECIMALS)).toBe(tc.expectedAmount);
      expect(receiptAmountToDecimal(baseUnits, ASSET)).toBe(tc.expectedAmount);

      const computed = computeAssetAmount(tc.reservationBound, tc.unitPrice, ASSET);
      expect(computed.baseUnitsString).toBe(tc.expectedBaseUnits);
      expect(computed.decimalString).toBe(tc.expectedAmount);
      expect(computed.decimals).toBe(7);
    }
  });

  it('matches every golden rate-card entry on GET /api/v3/gateway/challenge without rounding sub-cent routes to 0', async () => {
    process.env.SOROBAN_CONTRACT_ADDRESS = 'C_CONFIGURED_CONTRACT';
    process.env.STELLAR_NETWORK = 'testnet';
    const app = createApp();
    const publicKey = receiptService.getReceiptPublicKeys()[0]!.publicKeyPem;

    for (const tc of RATE_CARD_GOLDEN_CASES) {
      meteredRouteRegistry.registerRoute({
        path: `/api/v3/gateway/${tc.routeId}`,
        unitName: 'calls',
        unitPrice: tc.unitPrice,
        settlementAsset: ASSET,
        reservationBound: tc.reservationBound,
        requiredScope: 'llm:call',
        providerId: 'provider_golden',
      });

      const res = await request(app).get(`/api/v3/gateway/challenge?routeId=${tc.routeId}`);
      expect(res.status).toBe(402);
      expect(res.body.challenge.amount).toBe(tc.expectedAmount);
      expect(Number(res.body.challenge.amount)).toBeGreaterThan(0);
      expect(res.body.amountBaseUnits).toBe(tc.expectedBaseUnits);
      expect(res.body.assetDecimals).toBe(7);

      const headerRaw = res.headers[GATEWAY_PROTOCOL_HEADERS.PAYMENT_REQUIRED.toLowerCase()];
      const headerChallenge = JSON.parse(Buffer.from(headerRaw, 'base64').toString('utf8'));
      expect(headerChallenge).toEqual(res.body.challenge);

      const { signature, ...unsignedChallenge } = res.body.challenge;
      expect(
        verify(
          null,
          Buffer.from(canonicalize(unsignedChallenge)),
          createPublicKey(publicKey),
          Buffer.from(signature, 'base64'),
        ),
      ).toBe(true);
    }
  });
});
