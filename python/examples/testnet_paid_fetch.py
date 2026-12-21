import asyncio
import os

from stellar_sdk import Keypair

from syncro_paid_fetch import PaidClient


async def main():
    endpoint = os.environ["SYNCRO_PAID_URL"]
    secret = os.environ["SYNCRO_STELLAR_SECRET"]
    gateway_public_key = os.environ["SYNCRO_GATEWAY_PUBLIC_KEY"]
    payload = os.getenv("SYNCRO_REQUEST_JSON", '{"prompt":"Hello from Python"}')

    async with PaidClient(
        Keypair.from_secret(secret),
        gateway_public_key,
        provider_public_key_pem=os.getenv("SYNCRO_RECEIPT_PUBLIC_KEY_PEM"),
    ) as client:
        result = await client.paid_fetch(
            "POST",
            endpoint,
            headers={"content-type": "application/json"},
            content=payload,
        )
        print(f"HTTP {result.status_code}")
        print(result.response.text)
        if result.receipt is not None:
            print(f"Settlement receipt: {result.receipt}")
        if result.status_code == 402:
            raise SystemExit("Payment was not accepted; inspect the 402 response.")


if __name__ == "__main__":
    asyncio.run(main())
