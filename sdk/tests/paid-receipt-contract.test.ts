import { generateKeyPairSync, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { decodeReceiptHeader, receiptPayloadMessage, verifyReceipt } from "../src/receipts.js";
import { Money } from "../src/money.js";
import type { PaidReceiptPayload } from "../src/types.js";

describe("exact paid receipt contract", () => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const signerPublicKey = publicKey.export({ type: "spki", format: "pem" }).toString();

  function makeReceipt() {
    const payload: PaidReceiptPayload = {
      receiptId: "receipt-exact-1",
      requestHash: "a".repeat(64),
      route: "/echo",
      unit: "request",
      quantity: 2,
      amount: new Money(600n, "USDC", 7),
      rateCardVersion: "rc-v1",
      exchangeRate: 1,
      channelId: "channel-1",
      stateNonce: 17,
      timestamp: "2026-10-18T12:00:00.000Z",
      signerPublicKey,
      keyId: "primary-1",
    };
    return {
      ...payload,
      signature: sign(null, Buffer.from(receiptPayloadMessage(payload)), privateKey).toString("base64"),
    };
  }

  it("verifies and serializes receipts with exact Money values", () => {
    const receipt = makeReceipt();
    expect(verifyReceipt(receipt)).toBe(true);

    const header = Buffer.from(JSON.stringify(receipt)).toString("base64url");
    const decoded = decodeReceiptHeader(header);
    expect(decoded.amount).toEqual(receipt.amount);
    expect(verifyReceipt(decoded)).toBe(true);
  });

  it("rejects legacy number amounts in receipt headers", () => {
    const fixture = JSON.parse(
      readFileSync(path.resolve(__dirname, "../../shared/fixtures/paid-receipt.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(fixture.amount).toBe(600);
    const header = Buffer.from(JSON.stringify(fixture)).toString("base64url");
    expect(() => decodeReceiptHeader(header)).toThrow(/Serialized Money/);
  });
});
