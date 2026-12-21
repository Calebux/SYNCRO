import base64
import json
import unittest

import httpx
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from stellar_sdk import Keypair

from syncro_paid_fetch import PaidClient
from syncro_paid_fetch.protocol import (
    canonicalize_json,
    parse_signed_receipt,
    verify_signed_receipt,
)


def encode_header(value):
    return base64.b64encode(
        json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    ).decode("ascii")


class PaidFetchTests(unittest.IsolatedAsyncioTestCase):
    async def test_signed_stellar_challenge_retries_and_verifies_receipt(self):
        gateway = Keypair.random()
        payer = Keypair.random()
        requirement = {
            "scheme": "exact",
            "network": "stellar:testnet",
            "amount": "0.0000001",
            "asset": "USDC:GTESTASSET",
            "payTo": Keypair.random().public_key,
            "maxTimeoutSeconds": 60,
        }
        unsigned_challenge = {"x402Version": 2, "accepts": [requirement]}
        challenge = {
            **unsigned_challenge,
            "signature": base64.b64encode(
                gateway.sign(canonicalize_json(unsigned_challenge).encode("utf-8"))
            ).decode("ascii"),
        }
        call_count = 0

        async def handler(request):
            nonlocal call_count
            call_count += 1
            if call_count == 1:
                return httpx.Response(
                    402,
                    headers={"PAYMENT-REQUIRED": encode_header(challenge)},
                )

            payment_header = request.headers["PAYMENT-SIGNATURE"]
            payment = json.loads(base64.b64decode(payment_header))
            proof = {
                "x402Version": payment["x402Version"],
                "accepted": payment["accepted"],
                "payload": {},
            }
            payer.verify(
                canonicalize_json(proof).encode("utf-8"),
                base64.b64decode(payment["payload"]["signature"]),
            )
            return httpx.Response(
                200,
                headers={
                    "PAYMENT-RESPONSE": encode_header(
                        {
                            "success": True,
                            "transaction": "testnet-tx",
                            "network": "stellar:testnet",
                        }
                    )
                },
                json={"paid": True},
            )

        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as transport:
            async with PaidClient(
                payer,
                gateway.public_key,
                client=transport,
            ) as paid:
                result = await paid.paid_fetch(
                    "POST",
                    "https://gateway.test/paid",
                    json={"prompt": "hello"},
                )

        self.assertEqual(call_count, 2)
        self.assertEqual(result.status_code, 200)
        self.assertEqual(result.json(), {"paid": True})
        self.assertEqual(result.receipt.network, "stellar:testnet")
        self.assertTrue(result.receipt.success)

    async def test_invalid_challenge_signature_is_never_paid(self):
        gateway = Keypair.random()
        payer = Keypair.random()
        challenge = {
            "x402Version": 2,
            "accepts": [
                {
                    "scheme": "exact",
                    "network": "stellar:testnet",
                    "amount": "1",
                    "asset": "USDC:GTESTASSET",
                    "payTo": Keypair.random().public_key,
                }
            ],
            "signature": base64.b64encode(b"x" * 64).decode("ascii"),
        }
        calls = 0

        async def handler(_request):
            nonlocal calls
            calls += 1
            return httpx.Response(402, headers={"PAYMENT-REQUIRED": encode_header(challenge)})

        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as transport:
            paid = PaidClient(payer, gateway.public_key, client=transport)
            result = await paid.paid_fetch("GET", "https://gateway.test/paid")

        self.assertEqual(calls, 1)
        self.assertEqual(result.status_code, 402)

    async def test_receipt_must_confirm_challenge_network(self):
        gateway = Keypair.random()
        payer = Keypair.random()
        requirement = {
            "scheme": "exact",
            "network": "stellar:testnet",
            "amount": "1",
            "asset": "USDC:GTESTASSET",
            "payTo": Keypair.random().public_key,
        }
        unsigned_challenge = {"x402Version": 2, "accepts": [requirement]}
        challenge = {
            **unsigned_challenge,
            "signature": base64.b64encode(
                gateway.sign(canonicalize_json(unsigned_challenge).encode("utf-8"))
            ).decode("ascii"),
        }
        calls = 0

        async def handler(_request):
            nonlocal calls
            calls += 1
            if calls == 1:
                return httpx.Response(402, headers={"PAYMENT-REQUIRED": encode_header(challenge)})
            return httpx.Response(
                200,
                headers={
                    "PAYMENT-RESPONSE": encode_header(
                        {"success": True, "network": "stellar:pubnet"}
                    )
                },
            )

        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as transport:
            paid = PaidClient(payer, gateway.public_key, client=transport)
            with self.assertRaisesRegex(ValueError, "network does not match"):
                await paid.paid_fetch("GET", "https://gateway.test/paid")

    def test_signed_exact_money_receipt_verifies_against_pinned_key(self):
        private_key = Ed25519PrivateKey.generate()
        public_key_pem = private_key.public_key().public_bytes(
            serialization.Encoding.PEM,
            serialization.PublicFormat.SubjectPublicKeyInfo,
        ).decode("ascii")
        payload = {
            "receiptId": "receipt-python-vector",
            "requestHash": "a" * 64,
            "route": "/paid",
            "unit": "request",
            "quantity": 2,
            "amount": {"minorUnits": "700", "assetCode": "USDC", "decimals": 7},
            "rateCardVersion": "rc-v1",
            "exchangeRate": 1,
            "channelId": "channel-python-vector",
            "stateNonce": 17,
            "timestamp": "2026-10-18T12:00:00.000Z",
            "signerPublicKey": public_key_pem,
            "keyId": "provider-1",
        }
        signature = base64.b64encode(
            private_key.sign(canonicalize_json(payload).encode("utf-8"))
        ).decode("ascii")
        raw_receipt = json.dumps(
            {**payload, "signature": signature},
            ensure_ascii=False,
            separators=(",", ":"),
        ).encode("utf-8")
        header = base64.urlsafe_b64encode(raw_receipt).decode("ascii").rstrip("=")

        parsed = parse_signed_receipt(header)
        self.assertIsNotNone(parsed)
        verified = verify_signed_receipt(
            parsed,
            public_key_pem,
            expected_channel_id="channel-python-vector",
            expected_nonce=17,
        )
        self.assertEqual(verified["amount"]["minorUnits"], "700")

        altered = dict(parsed)
        altered["amount"] = {"minorUnits": "701", "assetCode": "USDC", "decimals": 7}
        with self.assertRaisesRegex(ValueError, "signature could not be verified"):
            verify_signed_receipt(altered, public_key_pem)


if __name__ == "__main__":
    unittest.main()
