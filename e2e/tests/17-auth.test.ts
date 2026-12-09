/**
 * Scenario 17: wallet sign-in and cross-site requests (review R3, R4, R5,
 * R15 body limit; Neon G2, G11 and "GET challenge/get lets anyone overwrite a
 * pending challenge").
 *
 * - The challenge is an EIP-4361 message bound to the frontend's host and
 *   origin (APP_URL) and the configured chain; a signed message with another
 *   domain or chain id is refused, and a signature signs in once.
 * - Challenges are keyed by nonce: a stranger asking for a challenge for the
 *   victim's address does not replace the victim's pending one.
 * - A request carrying the session cookie from a foreign Origin (or Referer)
 *   is refused with 403 and gets no Access-Control-Allow-Origin header.
 */
import { describe, expect, it } from 'vitest';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { parseSiweMessage } from 'viem/siwe';
import { apiBaseUrl, chainId, frontendUrl } from '../helpers/harness';

const EVIL = 'https://evil.example';
const frontendOrigin = new URL(frontendUrl).origin;
const frontendHost = new URL(frontendUrl).host;

const freshAccount = () => privateKeyToAccount(generatePrivateKey());

const getChallenge = async (address: `0x${string}`) => {
  // POST since second review S5 (it stores the challenge)
  const response = await fetch(
    `${apiBaseUrl}/v3/auth/challenge/get?address=${address}&chainFamily=ETH`,
    { method: 'POST' },
  );
  expect(response.status).toBe(200);
  return (await response.json()) as { challenge: string; nonce?: string };
};

const signIn = (body: Record<string, unknown>) =>
  fetch(`${apiBaseUrl}/v3/auth/web3/sign-in`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ chainFamily: 'ETH', ...body }),
  });

/** Signs in a fresh wallet; returns the session cookie. */
const sessionCookie = async () => {
  const account = freshAccount();
  const { challenge } = await getChallenge(account.address);
  const signature = await account.signMessage({ message: challenge });
  const response = await signIn({
    address: account.address,
    message: challenge,
    signature,
  });
  expect(response.status).toBeLessThan(300);
  const cookie = response.headers
    .getSetCookie()
    .map((value) => value.split(';')[0])
    .join('; ');
  expect(cookie).not.toBe('');
  return cookie;
};

describe('scenario 17: sign-in and cross-site requests', () => {
  it('the challenge is an EIP-4361 message for the frontend and the chain', async () => {
    const account = freshAccount();
    const { challenge, nonce } = await getChallenge(account.address);
    const parsed = parseSiweMessage(challenge);
    expect(parsed.domain).toBe(frontendHost);
    expect(new URL(parsed.uri ?? '').origin).toBe(frontendOrigin);
    expect(parsed.chainId).toBe(chainId);
    expect(parsed.address?.toLowerCase()).toBe(account.address.toLowerCase());
    expect(parsed.nonce).toBe(nonce);
    expect(parsed.issuedAt).toBeInstanceOf(Date);
    expect(parsed.expirationTime).toBeInstanceOf(Date);
  });

  it('refuses a signed message with another domain, URI or chain id', async () => {
    const account = freshAccount();
    const { challenge } = await getChallenge(account.address);
    const forgeries = [
      challenge.replace(`${frontendHost} wants`, 'evil.example wants'),
      challenge.replace(`URI: ${frontendOrigin}`, `URI: ${EVIL}`),
      challenge.replace(`Chain ID: ${chainId}`, 'Chain ID: 1'),
    ];
    for (const message of forgeries) {
      expect(message).not.toBe(challenge);
      const signature = await account.signMessage({ message });
      const response = await signIn({
        address: account.address,
        message,
        signature,
      });
      expect(response.status).toBe(401);
    }
    // the genuine challenge is still pending and signs in
    const signature = await account.signMessage({ message: challenge });
    const ok = await signIn({ address: account.address, message: challenge, signature });
    expect(ok.status).toBeLessThan(300);
  });

  it('refuses a replayed signature', async () => {
    const account = freshAccount();
    const { challenge } = await getChallenge(account.address);
    const signature = await account.signMessage({ message: challenge });
    const body = { address: account.address, message: challenge, signature };

    expect((await signIn(body)).status).toBeLessThan(300);
    expect((await signIn(body)).status).toBe(401);
  });

  it("a stranger's challenge request does not replace the victim's pending one", async () => {
    const victim = freshAccount();
    const { challenge } = await getChallenge(victim.address);
    // anybody may ask for a challenge for any address
    const stranger = await getChallenge(victim.address);
    expect(stranger.challenge).not.toBe(challenge);

    const signature = await victim.signMessage({ message: challenge });
    const response = await signIn({
      address: victim.address,
      message: challenge,
      signature,
    });
    expect(response.status).toBeLessThan(300);
  });

  it('refuses a cookie-carrying state-changing request from a foreign origin', async () => {
    const cookie = await sessionCookie();
    const disable = (headers: Record<string, string>) =>
      fetch(`${apiBaseUrl}/v3/orders/disable`, {
        method: 'PUT',
        headers: { cookie, ...headers },
      });

    for (const headers of [
      { origin: EVIL },
      { origin: 'null' },
      { referer: `${EVIL}/page` },
    ]) {
      const response = await disable(headers);
      expect(response.status).toBe(403);
      expect(response.headers.get('access-control-allow-origin')).not.toBe(EVIL);
      expect(response.headers.get('access-control-allow-origin')).not.toBe('null');
    }

    // sign-out from a foreign page is refused too (POST since second review S5)
    const signOut = await fetch(`${apiBaseUrl}/v3/auth/web3/sign-out`, {
      method: 'POST',
      headers: { cookie, origin: EVIL },
    });
    expect(signOut.status).toBe(403);

    // the preflight a browser sends first gets no permission for the origin
    const preflight = await fetch(`${apiBaseUrl}/v3/orders/disable`, {
      method: 'OPTIONS',
      headers: {
        origin: EVIL,
        'access-control-request-method': 'PUT',
      },
    });
    expect(preflight.headers.get('access-control-allow-origin')).toBeNull();

    // the frontend's origin, and clients that send no Origin, still work
    const fromApp = await disable({ origin: frontendOrigin });
    expect(fromApp.status).toBe(200);
    expect(fromApp.headers.get('access-control-allow-origin')).toBe(frontendOrigin);
    expect(fromApp.headers.get('access-control-allow-credentials')).toBe('true');
    // second review S5: a cookie-carrying write with neither Origin nor
    // Referer passes only with the browser's Sec-Fetch-Site: same-origin/site
    expect((await disable({})).status).toBe(403);
    expect((await disable({ 'sec-fetch-site': 'cross-site' })).status).toBe(403);
    expect((await disable({ 'sec-fetch-site': 'same-origin' })).status).toBe(200);
  });

  it('refuses a request body over 1 MB', async () => {
    const response = await fetch(`${apiBaseUrl}/v3/orders`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ padding: 'x'.repeat(2 * 1024 * 1024) }),
    });
    expect(response.status).toBe(413);
  });
});
