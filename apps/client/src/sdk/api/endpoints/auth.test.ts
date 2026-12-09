import { createSiweMessage } from 'viem/siwe';
import { describe, expect, it } from 'vitest';
import { signInMessageProblem } from './auth';

const address = '0x8DF0bDf72220aa4ac77cef375c2210b134Bd9e56' as const;
const message = (domain: string, chainId: number) =>
  createSiweMessage({
    address,
    chainId,
    domain,
    uri: `http://${domain}`,
    version: '1',
    nonce: 'a'.repeat(32),
    issuedAt: new Date(),
  });
const expected = { host: 'localhost:3000', chainId: 1868, address };

describe('signInMessageProblem', () => {
  it('accepts the message for this page, chain and wallet', () => {
    expect(
      signInMessageProblem(message('localhost:3000', 1868), expected),
    ).toBeNull();
  });

  it('refuses another domain, chain, wallet, or a message that is not EIP-4361', () => {
    expect(
      signInMessageProblem(message('evil.example', 1868), expected),
    ).toMatch(/evil\.example/);
    expect(
      signInMessageProblem(message('localhost:3000', 1), expected),
    ).toMatch(/chain 1/);
    expect(
      signInMessageProblem(message('localhost:3000', 1868), {
        ...expected,
        address: '0x0000000000000000000000000000000000000001',
      }),
    ).toMatch(/another wallet/);
    expect(signInMessageProblem('Welcome!\n\nNonce:\nabc', expected)).toMatch(
      /did not send/,
    );
  });
});
