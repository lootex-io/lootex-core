import { parseSiweMessage } from 'viem/siwe';
import type { Account } from '../../account/types';
import { apiPath } from '../path';
import type { createRequest } from '../request';

export type GetChallengeParams = {
  address: `0x${string}`;
  chainFamily?: 'ETH';
};
export type GetChallengeResponse = {
  chainFamily: 'ETH';
  address: `0x${string}`;
  /**
   * EIP-4361 (Sign-In with Ethereum) message the wallet signs with
   * `personal_sign`; it is sent back unchanged with the signature
   */
  challenge: string;
  /** The nonce of the message; the server keeps the challenge under it */
  nonce: string;
};

/** The challenge message exactly as signed, and its signature */
export type SignInParams = {
  address: `0x${string}`;
  message: string;
  signature: `0x${string}`;
  chainFamily?: 'ETH';
  provider?: 'COMPATIBLE_INJECTED';
  transport?: 'Injected';
};

/** The signed-in account and the wallet it signed in with */
export type AuthAccount = {
  id: string;
  username: string;
  avatarUrl: string | null;
  introduction: string | null;
  walletId: string;
  address: `0x${string}`;
};

/**
 * Why a sign-in message must not be signed here, or null when it is for this
 * page (`host`, e.g. `window.location.host`), this chain and this address.
 * The server issues the message; this catches a misconfigured APP_URL before
 * the wallet shows its own domain-mismatch warning.
 */
export const signInMessageProblem = (
  message: string,
  expected: { host: string; chainId: number; address: `0x${string}` },
): string | null => {
  const parsed = parseSiweMessage(message);
  if (!parsed.domain || !parsed.nonce || !parsed.address) {
    return 'The server did not send a sign-in message.';
  }
  if (parsed.domain !== expected.host) {
    return `The sign-in message is for ${parsed.domain}, not this site (${expected.host}).`;
  }
  if (parsed.chainId !== expected.chainId) {
    return `The sign-in message is for chain ${parsed.chainId}, not ${expected.chainId}.`;
  }
  if (parsed.address.toLowerCase() !== expected.address.toLowerCase()) {
    return 'The sign-in message is for another wallet.';
  }
  return null;
};

export const createAuthEndpoints = (
  request: ReturnType<typeof createRequest>,
) => ({
  getChallenge: ({ address, chainFamily = 'ETH' }: GetChallengeParams) => {
    return request<GetChallengeResponse>({
      method: 'POST',
      path: apiPath('v3', 'auth', 'challenge', 'get'),
      query: { address, chainFamily },
    });
  },
  /** Sets the httpOnly session cookie and returns the account */
  signIn: (params: SignInParams) => {
    return request<Account>({
      method: 'POST',
      path: apiPath('v3', 'auth', 'web3', 'sign-in'),
      body: params,
    });
  },
  signOut: () => {
    return request<unknown>({
      method: 'POST',
      path: apiPath('v3', 'auth', 'web3', 'sign-out'),
    });
  },
  me: () => {
    return request<AuthAccount>({
      method: 'GET',
      path: apiPath('v3', 'auth', 'accounts', 'me'),
    });
  },
});
