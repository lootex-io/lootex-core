/**
 * Review 5, V16: every URL in every log line was cut to scheme://host, so a
 * token-import failure no longer said which token URI failed. Now:
 *
 *   - user info, query and fragment always go;
 *   - the path stays for content URLs (ipfs:, ar:, an https metadata host);
 *   - the path goes for an RPC / provider host (a configured service URL's
 *     host, a host named like a node or a provider), for any non-web scheme
 *     (ws, wss, postgres, redis, …) and wherever a path segment looks like a
 *     key (long, letters and digits, not an IPFS CID or 0x hex).
 *
 * e2e 23 still holds: a keyed RPC URL never reaches a log line.
 * RED before the fix: $R5/red/V16-red.txt.
 */
import { redactText, setSecretSourceForTests, urlsToHost } from './redact';

// @types/jest is not installed in this workspace; declare the globals used here.
declare const describe: any, it: any, expect: any, beforeAll: any, afterAll: any;

const CID = 'QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG';

describe('V16: URL paths in log lines', () => {
  beforeAll(() =>
    setSecretSourceForTests(() => ['http://rpc-proxy:8545/api', 'https://node.internal.example/mykey123secret']),
  );
  afterAll(() => setSecretSourceForTests());

  it.each([
    // content URLs keep their path, lose query / fragment / user info
    [`import failed for ipfs://${CID}/1.json`, `import failed for ipfs://${CID}/1.json`],
    [`GET https://ipfs.io/ipfs/${CID}/7 504`, `GET https://ipfs.io/ipfs/${CID}/7 504`],
    ['https://meta.example.com/token/1.json?sig=abc#x', 'https://meta.example.com/token/1.json'],
    ['https://user:pw@meta.example.com/api/token/12', 'https://meta.example.com/api/token/12'],
    [`https://meta.example.com/0x${'ab'.repeat(20)}/3`, `https://meta.example.com/0x${'ab'.repeat(20)}/3`],
    ['ar://abc123/meta.json', 'ar://abc123/meta.json'],
    // RPC / provider hosts and keys lose the path
    ['https://rpc.example/v2/E2EKEY0123', 'https://rpc.example'],
    ['https://eth-mainnet.g.alchemy.com/v2/abcdef123456', 'https://eth-mainnet.g.alchemy.com'],
    ['https://mainnet.infura.io/v3/0123456789abcdef', 'https://mainnet.infura.io'],
    ['https://eth-mainnet.example.io/v2/SECRETKEY123', 'https://eth-mainnet.example.io'],
    ['http://rpc-proxy:8545/api', 'http://rpc-proxy:8545'],
    ['https://node.internal.example/mykey123secret', 'https://node.internal.example'],
    ['https://api.provider.io/v1/9f8a7b6c5d4e3f2a1b0c9d8e7f6a5b4c/x', 'https://api.provider.io'],
    ['https://cdn.example.com/a/9f8a7b6c-5d4e-3f2a-1b0c-9d8e7f6a5b4c', 'https://cdn.example.com'],
    // non-web schemes: host only
    ['wss://ws.example:8546/ws/KEY', 'wss://ws.example:8546'],
    ['postgres://u:p@db:5432/dex', 'postgres://db:5432'],
  ])('%s', (input, expected) => {
    expect(urlsToHost(input)).toBe(expected);
    expect(redactText(input)).toBe(expected);
  });
});
