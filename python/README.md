# SYNCRO paid-fetch for Python

An async `httpx` consumer for x402 v2 Stellar challenges. The client verifies
the gateway's Ed25519 challenge signature before signing a payment proof with a
`stellar-sdk` `Keypair`, retries the original request once, and validates the
`PAYMENT-RESPONSE` receipt and its network.

The x402 `PAYMENT-RESPONSE` contract is a settlement status, not a detached
cryptographic receipt. It is validated for shape, success, and network match.
The signed challenge and payment proof are cryptographically verified. When an
`X-SYNCRO-RECEIPT` header is returned, the client verifies its exact-money
payload against a pinned `provider_public_key_pem`; the signed receipt is
available separately as `result.signed_receipt`.

## Install

```sh
python -m pip install -e .
```

## Use

```python
import asyncio
import os

from stellar_sdk import Keypair
from syncro_paid_fetch import PaidClient


async def main():
    async with PaidClient(
        Keypair.from_secret(os.environ["SYNCRO_STELLAR_SECRET"]),
        os.environ["SYNCRO_GATEWAY_PUBLIC_KEY"],
    ) as client:
        result = await client.paid_fetch(
            "POST",
            os.environ["SYNCRO_PAID_URL"],
            json={"prompt": "Hello from Python"},
        )
        if result.receipt:
            print(result.receipt)
        print(result.response.json())


asyncio.run(main())
```

`SYNCRO_GATEWAY_PUBLIC_KEY` must be the trusted gateway Ed25519 public key,
provided as PEM or a Stellar `G...` public key. Unsigned, invalid, malformed,
non-Stellar, and unsupported challenges are returned unchanged without retry.
Only replayable request bodies are supported because a paid request may need
one retry.

Set `SYNCRO_RECEIPT_PUBLIC_KEY_PEM` when the endpoint returns signed
`X-SYNCRO-RECEIPT` headers.

The package also provides `encode_channel_state`, `channel_state_digest`, and
`sign_channel_state` for conformance with the shared settlement vectors. Those
vectors cover the settlement HMAC format; x402 payment proofs use the consumer's
Stellar Ed25519 keypair instead.

## Test

From this directory:

```sh
python -m unittest discover -s tests -v
```

## TestPyPI release

Build and upload to TestPyPI before a production release:

```sh
python -m pip install build twine
python -m build
python -m twine upload --repository-url https://test.pypi.org/legacy/ dist/*
```

Configure a TestPyPI API token with Twine's standard `__token__` username
before uploading. To install the test package:

```sh
python -m pip install --index-url https://test.pypi.org/simple/ \
  --extra-index-url https://pypi.org/simple/ syncro-paid-fetch
```

For the testnet sample, install the package locally with
`python -m pip install -e .`, set `SYNCRO_PAID_URL`,
`SYNCRO_STELLAR_SECRET`, and `SYNCRO_GATEWAY_PUBLIC_KEY`, then run:

```sh
python examples/testnet_paid_fetch.py
```

The endpoint must expose a compatible signed x402 v2 Stellar challenge. The
sample does not include credentials, create a wallet, fund an account, or
submit a Stellar transaction.
