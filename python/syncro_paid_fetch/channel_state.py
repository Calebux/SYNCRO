from __future__ import annotations

import hashlib
import hmac
import re
from collections.abc import Mapping
from typing import Any

BALANCE_PATTERN = re.compile(r"^-?\d+$")


def encode_channel_state(state: Mapping[str, Any]) -> str:
    """Encode a settlement channel state using packages/settlement's field order."""
    required = (
        "channelId",
        "contractAddress",
        "contractVersion",
        "nonce",
        "payerBalance",
        "payeeBalance",
        "windowStart",
        "windowEnd",
    )
    if any(key not in state for key in required):
        raise ValueError("Channel state is missing a required field")
    for key in ("channelId", "contractAddress"):
        if not isinstance(state[key], str) or not state[key]:
            raise ValueError(f"{key} must be a non-empty string")
    for key in ("contractVersion", "nonce", "windowStart", "windowEnd"):
        if isinstance(state[key], bool) or not isinstance(state[key], int):
            raise ValueError(f"{key} must be an integer")
    for key in ("payerBalance", "payeeBalance"):
        if not isinstance(state[key], str) or not BALANCE_PATTERN.fullmatch(state[key]):
            raise ValueError(f"{key} must be a decimal integer string")

    return "|".join(
        (
            "v3-channel-state",
            str(state["contractVersion"]),
            state["contractAddress"],
            state["channelId"],
            str(state["nonce"]),
            state["payerBalance"],
            state["payeeBalance"],
            str(state["windowStart"]),
            str(state["windowEnd"]),
        )
    )


def channel_state_digest(state: Mapping[str, Any]) -> str:
    return hashlib.sha256(encode_channel_state(state).encode("utf-8")).hexdigest()


def sign_channel_state(state: Mapping[str, Any], signing_key: str) -> str:
    """Sign the shared settlement state encoding with the HMAC scheme in the vectors."""
    if not isinstance(signing_key, str) or not signing_key:
        raise ValueError("signing_key must be a non-empty string")
    payload = encode_channel_state(state).encode("utf-8")
    return hmac.new(signing_key.encode("utf-8"), payload, hashlib.sha256).hexdigest()
