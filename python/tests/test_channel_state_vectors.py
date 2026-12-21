import json
import unittest
from pathlib import Path

from syncro_paid_fetch.channel_state import (
    channel_state_digest,
    encode_channel_state,
    sign_channel_state,
)


class ChannelStateVectorTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        path = Path(__file__).resolve().parents[2] / "tests/vectors/channel-state-vectors.json"
        cls.vector_file = json.loads(path.read_text(encoding="utf-8"))

    def test_vectors_match_shared_encoding_digest_and_signature(self):
        for vector in self.vector_file["vectors"]:
            with self.subTest(vector=vector["name"]):
                state = vector["state"]
                expected = vector["expected"]
                self.assertEqual(encode_channel_state(state), expected["encoded"])
                self.assertEqual(channel_state_digest(state), expected["digest"])
                self.assertEqual(
                    sign_channel_state(state, vector["signingKey"]),
                    expected["signature"],
                )


if __name__ == "__main__":
    unittest.main()
