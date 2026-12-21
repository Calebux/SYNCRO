import { readFileSync } from 'fs';
import { join } from 'path';
import {
  encodeChannelState,
  channelStateDigest,
  signChannelState,
  type ChannelState,
  HmacChannelStateSigner,
} from '@syncro/settlement';

interface TestVector {
  name: string;
  state: {
    channelId: string;
    contractAddress: string;
    contractVersion: number;
    nonce: number;
    payerBalance: string;
    payeeBalance: string;
    windowStart: number;
    windowEnd: number;
  };
  signingKey: string;
  expected: {
    encoded: string;
    digest: string;
    signature: string;
  };
}

interface VectorFile {
  vectors: TestVector[];
}

describe('Cross-language channel-state test vectors (TypeScript suite)', () => {
  const vectorsPath = join(__dirname, 'channel-state-vectors.json');
  const vectorFile = JSON.parse(readFileSync(vectorsPath, 'utf8')) as VectorFile;

  for (const vector of vectorFile.vectors) {
    const state: ChannelState = {
      channelId: vector.state.channelId,
      contractAddress: vector.state.contractAddress,
      contractVersion: String(vector.state.contractVersion),
      nonce: vector.state.nonce,
      payerBalance: BigInt(vector.state.payerBalance),
      payeeBalance: BigInt(vector.state.payeeBalance),
      windowStart: vector.state.windowStart,
      windowEnd: vector.state.windowEnd,
    };

    const signer = new HmacChannelStateSigner(vector.signingKey);

    describe(vector.name, () => {
      it('matches the shared canonical encoding', () => {
        const encoded1 = encodeChannelState(state);
        expect(encoded1).toBe(vector.expected.encoded);
      });

      it('matches the shared digest and signature', () => {
        expect(channelStateDigest(state)).toBe(vector.expected.digest);
        const signed = signChannelState(state, signer);
        expect(signed.signature).toBe(vector.expected.signature);
      });
    });
  }
});