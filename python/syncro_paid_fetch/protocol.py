from __future__ import annotations

import base64
import binascii
import json
import math
import re
from collections.abc import Mapping
from decimal import Decimal
from typing import Any

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
from stellar_sdk import Keypair

MAX_HEADER_LENGTH = 16_384
MAX_JSON_DEPTH = 16
FORBIDDEN_KEYS = {"__proto__", "constructor", "prototype"}
DECIMAL_AMOUNT_PATTERN = re.compile(r"^(?:0|[1-9]\d*)(?:\.\d+)?$")
BASE64_PATTERN = re.compile(r"^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$")
BASE64URL_PATTERN = re.compile(r"^[A-Za-z0-9_-]+={0,2}$")
RECEIPT_KEYS = {"success", "transaction", "network"}
SIGNED_RECEIPT_FIELDS = {
    "receiptId",
    "requestHash",
    "route",
    "unit",
    "quantity",
    "amount",
    "rateCardVersion",
    "exchangeRate",
    "channelId",
    "stateNonce",
    "timestamp",
    "signerPublicKey",
    "keyId",
}
REQUIREMENT_KEYS = {
    "scheme",
    "network",
    "amount",
    "asset",
    "payTo",
    "maxTimeoutSeconds",
}


class InvalidReceiptError(ValueError):
    """The payment response receipt is malformed."""


class ReceiptVerificationError(ValueError):
    """The receipt does not confirm the requested settlement."""


def _json_number(value: int | float) -> str:
    if isinstance(value, bool):
        raise TypeError("Boolean is not a JSON number here")
    if isinstance(value, int):
        if abs(value) > 9_007_199_254_740_991:
            raise ValueError("JSON integer is outside JavaScript's safe integer range")
        return str(value)
    if not math.isfinite(value):
        raise ValueError("Non-finite numbers are not valid canonical JSON")
    if value == 0:
        return "0"
    absolute = abs(value)
    rendered = repr(value).lower()
    if 1e-6 <= absolute < 1e21:
        return format(Decimal(rendered), "f").rstrip("0").rstrip(".")
    if "e" not in rendered:
        rendered = format(value, ".15e")
    mantissa, exponent = rendered.split("e", 1)
    if mantissa.endswith(".0"):
        mantissa = mantissa[:-2]
    exponent_value = int(exponent)
    exponent_text = f"+{exponent_value}" if exponent_value >= 0 else str(exponent_value)
    return f"{mantissa}e{exponent_text}"


def canonicalize_json(value: Any) -> str:
    """Serialize JSON using the sorted-key representation used by the TS SDK."""
    if value is None:
        return "null"
    if value is True:
        return "true"
    if value is False:
        return "false"
    if isinstance(value, (int, float)):
        return _json_number(value)
    if isinstance(value, str):
        return json.dumps(value, ensure_ascii=False, separators=(",", ":"))
    if isinstance(value, (list, tuple)):
        return "[" + ",".join(canonicalize_json(item) for item in value) + "]"
    if isinstance(value, Mapping):
        if any(not isinstance(key, str) for key in value):
            raise TypeError("Canonical JSON object keys must be strings")
        return "{" + ",".join(
            f"{canonicalize_json(key)}:{canonicalize_json(value[key])}"
            for key in sorted(value)
        ) + "}"
    raise TypeError(f"Unsupported JSON value: {type(value).__name__}")


def _stringify_json(value: Any) -> str:
    """Serialize JSON in insertion order, matching JSON.stringify for headers."""
    if isinstance(value, dict):
        return "{" + ",".join(
            f"{json.dumps(key, ensure_ascii=False)}:{_stringify_json(item)}"
            for key, item in value.items()
        ) + "}"
    if isinstance(value, list):
        return "[" + ",".join(_stringify_json(item) for item in value) + "]"
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return _json_number(value)
    if isinstance(value, (str, bool)) or value is None:
        return json.dumps(value, ensure_ascii=False, separators=(",", ":"))
    raise TypeError(f"Unsupported JSON value: {type(value).__name__}")


def _reject_duplicate_keys(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    result: dict[str, Any] = {}
    for key, value in pairs:
        if key in result:
            raise ValueError(f"Duplicate JSON key: {key}")
        result[key] = value
    return result


def _validate_tree(value: Any, depth: int = 0) -> bool:
    if depth > MAX_JSON_DEPTH:
        return False
    if isinstance(value, list):
        return all(_validate_tree(item, depth + 1) for item in value)
    if isinstance(value, dict):
        return all(
            key not in FORBIDDEN_KEYS and _validate_tree(item, depth + 1)
            for key, item in value.items()
        )
    return True


def _reject_json_constant(value: str) -> None:
    raise ValueError(f"Invalid JSON constant: {value}")


def _decode_header(header_value: str | None) -> dict[str, Any] | None:
    if (
        not isinstance(header_value, str)
        or not header_value
        or len(header_value) > MAX_HEADER_LENGTH
        or len(header_value) % 4 != 0
        or not BASE64_PATTERN.fullmatch(header_value)
    ):
        return None
    try:
        raw_bytes = base64.b64decode(header_value, validate=True)
        if base64.b64encode(raw_bytes).decode("ascii") != header_value:
            return None
        raw = raw_bytes.decode("utf-8", errors="strict")
        parsed = json.loads(
            raw,
            object_pairs_hook=_reject_duplicate_keys,
            parse_constant=_reject_json_constant,
        )
        if (
            not isinstance(parsed, dict)
            or not _validate_tree(parsed)
            or _stringify_json(parsed) != raw
        ):
            return None
        return parsed
    except (UnicodeDecodeError, ValueError, TypeError, binascii.Error):
        return None


def _non_empty_string(value: Any) -> bool:
    return isinstance(value, str) and bool(value.strip())


def _positive_decimal_string(value: Any) -> bool:
    return (
        isinstance(value, str)
        and DECIMAL_AMOUNT_PATTERN.fullmatch(value) is not None
        and Decimal(value) > 0
    )


def _valid_requirement(value: Any) -> bool:
    if not isinstance(value, dict) or set(value) - REQUIREMENT_KEYS:
        return False
    if not _non_empty_string(value.get("scheme")):
        return False
    if "network" in value and not _non_empty_string(value["network"]):
        return False
    if "amount" in value and not _positive_decimal_string(value["amount"]):
        return False
    for key in ("asset", "payTo"):
        if key in value and not _non_empty_string(value[key]):
            return False
    if "maxTimeoutSeconds" in value:
        timeout = value["maxTimeoutSeconds"]
        if isinstance(timeout, bool) or not isinstance(timeout, (int, float)):
            return False
        if not math.isfinite(timeout) or timeout <= 0:
            return False
    return True


def _valid_resource(value: Any) -> bool:
    if not isinstance(value, dict) or set(value) - {"url", "description", "mimeType"}:
        return False
    if not _non_empty_string(value.get("url")):
        return False
    if "description" in value and not isinstance(value["description"], str):
        return False
    if "mimeType" in value and not _non_empty_string(value["mimeType"]):
        return False
    return True


def _verify_ed25519(public_key: str, message: bytes, signature: bytes) -> bool:
    try:
        if public_key.startswith("-----BEGIN"):
            loaded_key = serialization.load_pem_public_key(public_key.encode("ascii"))
            if not isinstance(loaded_key, Ed25519PublicKey):
                return False
            loaded_key.verify(signature, message)
            return True
        Keypair.from_public_key(public_key).verify(message, signature)
        return True
    except (InvalidSignature, ValueError, TypeError, UnicodeEncodeError):
        return False


def parse_payment_required(header_value: str | None) -> dict[str, Any] | None:
    """Parse an x402 v2 challenge from PAYMENT-REQUIRED, rejecting noncanonical JSON."""
    challenge = _decode_header(header_value)
    if challenge is None:
        return None
    if set(challenge) - {"x402Version", "signature", "error", "resource", "accepts"}:
        return None
    version = challenge.get("x402Version")
    if isinstance(version, bool) or not isinstance(version, int) or version != 2:
        return None
    if "signature" in challenge and not _non_empty_string(challenge["signature"]):
        return None
    if "error" in challenge and not _non_empty_string(challenge["error"]):
        return None
    if "resource" in challenge and not _valid_resource(challenge["resource"]):
        return None
    if "accepts" in challenge and (
        not isinstance(challenge["accepts"], list)
        or not all(_valid_requirement(item) for item in challenge["accepts"])
    ):
        return None
    return challenge


def verify_payment_required(challenge: Mapping[str, Any], gateway_public_key: str) -> bool:
    signature_text = challenge.get("signature")
    if not isinstance(signature_text, str):
        return False
    try:
        signature = base64.b64decode(signature_text, validate=True)
        if base64.b64encode(signature).decode("ascii") != signature_text:
            return False
    except (ValueError, binascii.Error):
        return False
    unsigned = {key: value for key, value in challenge.items() if key != "signature"}
    return _verify_ed25519(
        gateway_public_key,
        canonicalize_json(unsigned).encode("utf-8"),
        signature,
    )


def parse_payment_response(header_value: str | None) -> dict[str, Any] | None:
    """Parse x402's unsigned PAYMENT-RESPONSE settlement status."""
    receipt = _decode_header(header_value)
    if receipt is None or not receipt or set(receipt) - RECEIPT_KEYS:
        return None
    if not isinstance(receipt.get("success"), bool):
        return None
    for key in ("transaction", "network"):
        if key in receipt and not _non_empty_string(receipt[key]):
            return None
    return receipt


def parse_signed_receipt(header_value: str | None) -> dict[str, Any] | None:
    """Parse the exact-money X-SYNCRO-RECEIPT base64url header."""
    if (
        not isinstance(header_value, str)
        or not header_value
        or len(header_value) > MAX_HEADER_LENGTH
        or not BASE64URL_PATTERN.fullmatch(header_value)
    ):
        return None
    try:
        token = header_value.rstrip("=")
        raw_bytes = base64.urlsafe_b64decode(token + "=" * (-len(token) % 4))
        if base64.urlsafe_b64encode(raw_bytes).decode("ascii").rstrip("=") != token:
            return None
        raw = raw_bytes.decode("utf-8", errors="strict")
        receipt = json.loads(
            raw,
            object_pairs_hook=_reject_duplicate_keys,
            parse_constant=_reject_json_constant,
        )
        if (
            not isinstance(receipt, dict)
            or not _validate_tree(receipt)
            or _stringify_json(receipt) != raw
            or set(receipt) != SIGNED_RECEIPT_FIELDS | {"signature"}
        ):
            return None
        amount = receipt.get("amount")
        if (
            not all(_non_empty_string(receipt.get(key)) for key in (
                "receiptId",
                "requestHash",
                "route",
                "unit",
                "rateCardVersion",
                "channelId",
                "timestamp",
                "signerPublicKey",
                "keyId",
                "signature",
            ))
            or not isinstance(amount, dict)
            or set(amount) != {"minorUnits", "assetCode", "decimals"}
            or not isinstance(amount.get("minorUnits"), str)
            or re.fullmatch(r"-?\d+", amount["minorUnits"]) is None
            or not _non_empty_string(amount.get("assetCode"))
            or isinstance(amount.get("decimals"), bool)
            or not isinstance(amount.get("decimals"), int)
            or amount["decimals"] < 0
        ):
            return None
        for key in ("quantity", "exchangeRate"):
            value = receipt.get(key)
            if key == "exchangeRate" and value is None:
                continue
            if isinstance(value, bool) or not isinstance(value, (int, float)):
                return None
            if not math.isfinite(value) or value < 0:
                return None
        nonce = receipt.get("stateNonce")
        if isinstance(nonce, bool) or not isinstance(nonce, int) or nonce < 0:
            return None
        return receipt
    except (UnicodeDecodeError, ValueError, TypeError, binascii.Error):
        return None


def verify_signed_receipt(
    receipt: Mapping[str, Any],
    provider_public_key_pem: str,
    *,
    expected_channel_id: str | None = None,
    expected_nonce: int | None = None,
) -> dict[str, Any]:
    """Verify a signed inline receipt against a pinned provider Ed25519 key."""
    if not isinstance(receipt, Mapping) or set(receipt) != SIGNED_RECEIPT_FIELDS | {"signature"}:
        raise InvalidReceiptError("Signed receipt has an invalid shape")
    if not isinstance(provider_public_key_pem, str) or not provider_public_key_pem.strip():
        raise ReceiptVerificationError("A trusted provider public key is required")
    signer_public_key = receipt.get("signerPublicKey")
    if (
        not isinstance(signer_public_key, str)
        or signer_public_key.strip() != provider_public_key_pem.strip()
    ):
        raise ReceiptVerificationError("Receipt signer does not match the trusted provider key")
    if expected_channel_id is not None and receipt.get("channelId") != expected_channel_id:
        raise ReceiptVerificationError("Receipt channel does not match the expected channel")
    if expected_nonce is not None and receipt.get("stateNonce") != expected_nonce:
        raise ReceiptVerificationError("Receipt nonce does not match the expected nonce")

    signature_text = receipt.get("signature")
    try:
        signature = base64.b64decode(signature_text, validate=True)
        if base64.b64encode(signature).decode("ascii") != signature_text:
            raise ValueError("Noncanonical receipt signature encoding")
        public_key = serialization.load_pem_public_key(provider_public_key_pem.encode("ascii"))
        if not isinstance(public_key, Ed25519PublicKey):
            raise ValueError("Trusted receipt key is not Ed25519")
        payload = {key: value for key, value in receipt.items() if key != "signature"}
        public_key.verify(signature, canonicalize_json(payload).encode("utf-8"))
    except (InvalidSignature, ValueError, TypeError, UnicodeEncodeError, binascii.Error) as error:
        raise ReceiptVerificationError("Receipt signature could not be verified") from error
    return dict(receipt)


def verify_payment_response(
    receipt: Mapping[str, Any],
    expected_network: str,
) -> None:
    if receipt.get("success") is not True:
        raise ReceiptVerificationError("Payment response did not confirm successful settlement")
    receipt_network = receipt.get("network")
    if receipt_network is not None and receipt_network != expected_network:
        raise ReceiptVerificationError("Payment response network does not match the challenge")
