#!/usr/bin/env node
// A real wallet sign-in against a running API (review 6, X13), the way the
// frontend does it: POST auth/challenge/get, sign the EIP-4361 message with a
// fresh throwaway key, POST auth/web3/sign-in with the frontend's Origin.
// Prints the attributes of every Set-Cookie of the sign-in answer as JSON
// (never the cookie's value):
//   {"status":201,"cookies":[{"name":"marketplace_auth","valueLength":171,
//     "secure":true,"httpOnly":true,"sameSite":"lax","domain":null,"path":"/"}]}
//
//   node scripts/prod-profile/sign-in.mjs <api-base-url, e.g. http://127.0.0.1:22999/api> <frontend origin>
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

const [apiBase, origin] = process.argv.slice(2);
if (!apiBase || !origin) {
  console.error('usage: sign-in.mjs <api-base-url> <frontend-origin>');
  process.exit(2);
}
const account = privateKeyToAccount(generatePrivateKey());
const headers = { 'content-type': 'application/json', origin };

const challengeRes = await fetch(
  `${apiBase}/v3/auth/challenge/get?address=${account.address}&chainFamily=ETH`,
  { method: 'POST', headers },
);
if (!challengeRes.ok) {
  console.error(`challenge/get answered ${challengeRes.status}`);
  process.exit(1);
}
const { challenge } = await challengeRes.json();
if (typeof challenge !== 'string' || !challenge) {
  console.error('challenge/get returned no challenge');
  process.exit(1);
}
const signature = await account.signMessage({ message: challenge });
const res = await fetch(`${apiBase}/v3/auth/web3/sign-in`, {
  method: 'POST',
  headers,
  body: JSON.stringify({ address: account.address, message: challenge, signature, chainFamily: 'ETH' }),
});
const cookies = res.headers.getSetCookie().map((line) => {
  const [pair, ...attrs] = line.split(';').map((p) => p.trim());
  const eq = pair.indexOf('=');
  const out = {
    name: pair.slice(0, eq),
    valueLength: pair.length - eq - 1,
    secure: false,
    httpOnly: false,
    sameSite: null,
    domain: null,
    path: null,
  };
  for (const a of attrs) {
    const [k, v = ''] = a.split('=');
    const key = k.toLowerCase();
    if (key === 'secure') out.secure = true;
    else if (key === 'httponly') out.httpOnly = true;
    else if (key === 'samesite') out.sameSite = v.toLowerCase();
    else if (key === 'domain') out.domain = v;
    else if (key === 'path') out.path = v;
  }
  return out;
});
console.log(JSON.stringify({ status: res.status, cookies }));
process.exit(res.ok ? 0 : 1);
