import { apiClient } from '@/lib/lootex';
import { config, defaultChain } from '@/lib/wagmi';
import { signInMessageProblem } from '@/sdk/api/endpoints/auth';
import { ApiResponseError } from '@/sdk/exports/api';
import { getConnection, signMessage } from '@wagmi/core';

const isUnauthorized = (error: unknown) =>
  error instanceof ApiResponseError &&
  (error.status === 401 || error.status === 403);

/**
 * Signs the server's EIP-4361 challenge with the connected wallet and
 * exchanges it, unchanged, for the session cookie. Only guarded API routes
 * need this; trading does not.
 */
export const signIn = async () => {
  const { address } = getConnection(config);

  if (!address) {
    throw new Error('Please connect your wallet first.');
  }

  const { challenge } = await apiClient.auth.getChallenge({ address });
  const problem = signInMessageProblem(challenge, {
    host: window.location.host,
    chainId: defaultChain.id,
    address,
  });
  if (problem) {
    throw new Error(problem);
  }
  const signature = await signMessage(config, { message: challenge });

  return apiClient.auth.signIn({ address, message: challenge, signature });
};

export const signOut = () => apiClient.auth.signOut();

/**
 * Runs a call to a guarded API route; when the server answers that there is
 * no session, asks the wallet to sign in and runs the call once more.
 */
export const withSignIn = async <T>(call: () => Promise<T>): Promise<T> => {
  try {
    return await call();
  } catch (error) {
    if (!isUnauthorized(error)) throw error;
    await signIn();
    return call();
  }
};
