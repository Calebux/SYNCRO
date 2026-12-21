from __future__ import annotations

import base64
import binascii
import json
from dataclasses import dataclass
from typing import Any

import httpx
from stellar_sdk import Keypair

from .protocol import (
    InvalidReceiptError,
    ReceiptVerificationError,
    canonicalize_json,
    parse_payment_required,
    parse_payment_response,
    parse_signed_receipt,
    verify_payment_required,
    verify_payment_response,
    verify_signed_receipt,
)


@dataclass(frozen=True)
class PaymentReceipt:
    success: bool
    transaction: str | None = None
    network: str | None = None


@dataclass
class PaidResponse:
    response: httpx.Response
    receipt: PaymentReceipt | None = None
    signed_receipt: dict[str, Any] | None = None

    @property
    def status_code(self) -> int:
        return self.response.status_code

    @property
    def headers(self) -> httpx.Headers:
        return self.response.headers

    def json(self, **kwargs: Any) -> Any:
        return self.response.json(**kwargs)


class PaidClient:
    """httpx client that signs verified x402 v2 Stellar challenges and retries once."""

    def __init__(
        self,
        keypair: Keypair,
        gateway_public_key: str,
        *,
        provider_public_key_pem: str | None = None,
        client: httpx.AsyncClient | None = None,
    ) -> None:
        if not isinstance(keypair, Keypair):
            raise TypeError("keypair must be a stellar_sdk.Keypair")
        if not isinstance(gateway_public_key, str) or not gateway_public_key.strip():
            raise ValueError("gateway_public_key must be a trusted Ed25519 public key")
        self._keypair = keypair
        self._gateway_public_key = gateway_public_key.strip()
        self._provider_public_key_pem = (
            provider_public_key_pem.strip() if provider_public_key_pem is not None else None
        )
        self._client = client or httpx.AsyncClient()
        self._owns_client = client is None

    async def __aenter__(self) -> PaidClient:
        return self

    async def __aexit__(self, exc_type: Any, exc: Any, traceback: Any) -> None:
        await self.aclose()

    async def aclose(self) -> None:
        if self._owns_client:
            await self._client.aclose()

    async def paid_fetch(self, method: str, url: str, **kwargs: Any) -> PaidResponse:
        self._ensure_replayable(kwargs)
        response = await self._client.request(method, url, **kwargs)
        if response.status_code != 402:
            return PaidResponse(response)

        challenge = parse_payment_required(response.headers.get("PAYMENT-REQUIRED"))
        if challenge is None or not verify_payment_required(challenge, self._gateway_public_key):
            return PaidResponse(response)

        accepts = challenge.get("accepts")
        requirement = accepts[0] if isinstance(accepts, list) and accepts else None
        if not self._is_supported_requirement(requirement):
            return PaidResponse(response)

        proof = {
            "x402Version": 2,
            "accepted": requirement,
            "payload": {},
        }
        signature = base64.b64encode(
            self._keypair.sign(canonicalize_json(proof).encode("utf-8"))
        ).decode("ascii")
        signed_payload = {
            "x402Version": 2,
            "accepted": requirement,
            "payload": {"signature": signature},
        }
        payment_header = base64.b64encode(
            json.dumps(signed_payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        ).decode("ascii")

        retry_kwargs = dict(kwargs)
        retry_headers = httpx.Headers(kwargs.get("headers"))
        retry_headers["PAYMENT-SIGNATURE"] = payment_header
        retry_kwargs["headers"] = retry_headers
        retry_response = await self._client.request(method, url, **retry_kwargs)
        if retry_response.status_code == 402:
            return PaidResponse(retry_response)

        receipt_header = retry_response.headers.get("PAYMENT-RESPONSE")
        signed_receipt_header = retry_response.headers.get("X-SYNCRO-RECEIPT")
        signed_receipt = None
        if signed_receipt_header is not None:
            parsed_signed_receipt = parse_signed_receipt(signed_receipt_header)
            if parsed_signed_receipt is None:
                raise InvalidReceiptError("X-SYNCRO-RECEIPT is malformed or noncanonical")
            if self._provider_public_key_pem is None:
                raise ReceiptVerificationError(
                    "A trusted provider public key is required to verify X-SYNCRO-RECEIPT"
                )
            signed_receipt = verify_signed_receipt(
                parsed_signed_receipt,
                self._provider_public_key_pem,
            )
        if receipt_header is None:
            return PaidResponse(retry_response, signed_receipt=signed_receipt)
        receipt_data = parse_payment_response(receipt_header)
        if receipt_data is None:
            raise InvalidReceiptError("PAYMENT-RESPONSE is malformed or noncanonical")
        expected_network = requirement["network"]
        verify_payment_response(receipt_data, expected_network)
        receipt = PaymentReceipt(
            success=receipt_data["success"],
            transaction=receipt_data.get("transaction"),
            network=receipt_data.get("network"),
        )
        return PaidResponse(retry_response, receipt, signed_receipt)

    @staticmethod
    def _is_supported_requirement(value: Any) -> bool:
        return (
            isinstance(value, dict)
            and all(key in value for key in ("scheme", "network", "amount", "asset", "payTo"))
            and value["scheme"] == "exact"
            and isinstance(value["network"], str)
            and value["network"].startswith("stellar:")
        )

    @staticmethod
    def _ensure_replayable(kwargs: dict[str, Any]) -> None:
        content = kwargs.get("content")
        if content is not None and not isinstance(content, (bytes, str)):
            raise TypeError("paid_fetch requires replayable bytes or string content")
        if kwargs.get("files") is not None:
            raise TypeError("paid_fetch does not support streaming multipart uploads")
        data = kwargs.get("data")
        if data is not None and not isinstance(data, (dict, str, bytes)):
            raise TypeError("paid_fetch requires replayable request form data")
        if isinstance(data, dict) and any(
            not isinstance(key, str)
            or not isinstance(value, (str, bytes, int, float, bool))
            for key, value in data.items()
        ):
            raise TypeError("paid_fetch requires scalar, replayable request form data")

