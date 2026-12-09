/**
 * Scenario 23, review 3 (T2 / B2): no error answer of the API discloses
 * upstream error text — the RPC endpoint URL (provider keys live in its path),
 * SQL / database errors, stack frames, file paths, JavaScript runtime errors —
 * and every error answer carries a correlation id (header and body) that ties
 * it to the one redacted log line.
 *
 * Walks representative failures on every controller: the RPC endpoint down
 * (rpc-proxy fault answering an error whose text carries a keyed URL), a
 * database error (input that made a query fail), a validation error (may
 * name the field), an unknown route, a malformed JSON body, a missing session.
 *
 * Changes nothing: every write is refused or fails; the one signed order is
 * a 2-minute collection offer that the API cannot store while the RPC is down.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { generatePrivateKey } from 'viem/accounts';
import { erc20Abi, maxUint256, parseEther, zeroAddress, zeroHash } from 'viem';
import { answerProblems, responseGuardInstalled } from '../helpers/response-guard';
import { EIP_712_ORDER_TYPE } from '@/sdk/seaport/constants';
import { getOrderHash } from '@/sdk/seaport/get-order-hash';
import type { OrderComponents } from '@/sdk/seaport/types';
import {
  COLLECTION,
  SEAPORT_1_6_ABI,
  SEAPORT_ADDRESS,
  WETH,
  addressOf,
  apiBaseUrl,
  chainId,
  compose,
  publicClient,
  rpcFault,
  sleep,
  sql,
  waitFor,
  wallets,
  wethBalance,
  wrapEth,
} from '../helpers/harness';

type Wallet = (typeof wallets)['bidder'];

const SECRET_URL = 'https://rpc.example/v2/E2EKEY0123';
// the key also as a bare parameter (a node that echoes its request line)
const NODE_DOWN = { code: -32000, message: `node down at ${SECRET_URL} (apikey=E2EKEY0123)` };

/** What an error answer must never contain (body or header values). */
const DISCLOSURE: [label: string, pattern: RegExp][] = [
  ['a URL', /https?:|:\/\//i],
  ['the RPC proxy host', /rpc-proxy|rpc\.example|E2EKEY/i],
  ['SQL', /\b(SELECT|INSERT|UPDATE|DELETE)\b|syntax error at or near|invalid input syntax|relation "|Sequelize/],
  ['a stack frame', /\n\s*at\s|\bat\s+\S+\s+\(|\bat\s+(async\s+)?\//],
  ['a container path', /\/app\/|node_modules|\/usr\/src\//],
  ['a source location', /\.(ts|js):\d/],
  ['a JavaScript runtime error', /Cannot (read|set) propert|Cannot destructure|is not a function|is not defined/],
  ['an ethers dump', /\bcode=[A-Z_]+|version=[a-z-]+\/\d|requestBody=/],
  ['an echo of the unknown route', /Cannot (GET|POST|PUT|DELETE)/],
];
/** a 2xx answer may carry data URLs (images); it must still not carry the error */
const DISCLOSURE_IN_SUCCESS: [string, RegExp][] = [
  ['the RPC proxy host', /rpc-proxy|rpc\.example|E2EKEY/i],
  ['the node error', /node down/i],
  ['a serialised error', /"error"\s*:\s*\{/],
];

type Case = {
  controller: string;
  what: string;
  method: 'GET' | 'POST' | 'PUT';
  path: string;
  /** raw body (JSON text, or deliberately malformed) */
  body?: string;
  /** the status class we expect (4 = 4xx, 5 = 5xx, 2 = success allowed) */
  expect: (status: number) => boolean;
  /** text the answer must still contain (a validation message names its field) */
  mentions?: string;
};

type Answer = { status: number; headers: Record<string, string>; text: string };

const call = async (c: Pick<Case, 'method' | 'path' | 'body'>): Promise<Answer> => {
  const response = await fetch(`${apiBaseUrl}/${c.path}`, {
    method: c.method,
    headers: c.body !== undefined ? { 'content-type': 'application/json' } : {},
    body: c.body,
    signal: AbortSignal.timeout(120_000),
  });
  const headers: Record<string, string> = {};
  response.headers.forEach((value, name) => (headers[name] = value));
  return { status: response.status, headers, text: await response.text() };
};

const isError = (status: number) => status >= 400;
const anyError = (status: number) => status >= 400 && status < 600;
const clientError = (status: number) => status >= 400 && status < 500;

/** Collects every violation of one answer as readable lines. */
const violations = (c: Case, answer: Answer): string[] => {
  const found: string[] = [];
  const where = `${c.controller}: ${c.what} (${c.method} ${c.path}) -> ${answer.status}`;
  if (!c.expect(answer.status)) found.push(`${where}: unexpected status`);
  const headerText = Object.entries(answer.headers)
    .map(([name, value]) => `${name}: ${value}`)
    .join('\n');
  const patterns = isError(answer.status) ? DISCLOSURE : DISCLOSURE_IN_SUCCESS;
  for (const [label, pattern] of patterns) {
    if (pattern.test(answer.text)) {
      found.push(`${where}: body discloses ${label}: ${answer.text.slice(0, 300)}`);
    }
    if (isError(answer.status) && pattern.test(headerText)) {
      found.push(`${where}: a header discloses ${label}`);
    }
  }
  if (isError(answer.status)) {
    const id = answer.headers['x-correlation-id'];
    if (!id || !/^[0-9a-f-]{36}$/.test(id)) {
      found.push(`${where}: no X-Correlation-Id header`);
    } else {
      let body: { correlationId?: string } = {};
      try {
        body = JSON.parse(answer.text);
      } catch {
        // a non-JSON error body is a violation by itself
      }
      if (body.correlationId !== id) {
        found.push(`${where}: body correlationId does not match the header`);
      }
    }
  }
  if (c.mentions && !answer.text.includes(c.mentions)) {
    found.push(`${where}: the message no longer names "${c.mentions}"`);
  }
  return found;
};

const walk = async (cases: Case[]) => {
  const found: string[] = [];
  for (const c of cases) found.push(...violations(c, await call(c)));
  return found;
};

/** Seaport-signed collection offer (WETH offer for COLLECTION, `seconds` long). */
const signedOffer = async (seconds = 120) => {
  const w = wallets.bidder;
  const now = Math.floor(Date.now() / 1000);
  const counter = await publicClient.readContract({
    address: SEAPORT_ADDRESS,
    abi: SEAPORT_1_6_ABI,
    functionName: 'getCounter',
    args: [addressOf(w)],
  });
  const components = {
    offerer: addressOf(w),
    zone: zeroAddress,
    zoneHash: zeroHash,
    conduitKey: zeroHash,
    orderType: 1,
    startTime: (now - 60).toString(),
    endTime: (now + seconds).toString(),
    salt: generatePrivateKey(),
    offer: [
      {
        itemType: 1,
        token: WETH.address,
        identifierOrCriteria: '0',
        startAmount: parseEther('0.0001').toString(),
        endAmount: parseEther('0.0001').toString(),
      },
    ],
    consideration: [
      {
        itemType: 4,
        token: COLLECTION,
        identifierOrCriteria: '0',
        startAmount: '1',
        endAmount: '1',
        recipient: addressOf(w),
      },
    ],
    counter: counter.toString(),
    totalOriginalConsiderationItems: 1,
  } as unknown as OrderComponents;
  const signature = await w.signTypedData({
    domain: { name: 'Seaport', version: '1.6', chainId, verifyingContract: SEAPORT_ADDRESS },
    types: EIP_712_ORDER_TYPE,
    primaryType: 'OrderComponents',
    message: components as never,
  });
  const hash = getOrderHash(components);
  return {
    hash,
    components,
    body: JSON.stringify({
      ...components,
      signature,
      hash,
      exchangeAddress: SEAPORT_ADDRESS.toLowerCase(),
      category: 'OFFER',
      chainId: chainId.toString(),
    }),
  };
};

/** Seaport-signed collection offer body (2-minute WETH offer for COLLECTION). */
const signedOfferBody = async () => (await signedOffer(120)).body;

const HASH = `0x${'cd'.repeat(32)}`;
const UNKNOWN_TOKEN = '999991';

describe('error answers disclose nothing (T2 / B2)', () => {
  afterAll(async () => {
    await rpcFault.clear();
  });

  it('unknown routes, malformed bodies, validation and session errors', async () => {
    const found = await walk([
      { controller: 'app', what: 'unknown route (URL in the query)', method: 'GET', path: 'v3/no-such-route?u=https://x.example/k', expect: (s) => s === 404 },
      { controller: 'app', what: 'unknown route outside v3', method: 'POST', path: 'no/such/route', body: '{}', expect: (s) => s === 404 },
      { controller: 'order', what: 'malformed JSON body', method: 'POST', path: 'v3/orders', body: '{bad json', expect: (s) => s === 400 },
      { controller: 'order', what: 'validation: unknown sort', method: 'GET', path: 'v3/orders?sortBy=bogus&page=1&limit=10', expect: (s) => s === 400, mentions: 'sortBy' },
      { controller: 'order', what: 'empty bulk', method: 'POST', path: 'v3/orders/bulk', body: '[]', expect: clientError },
      { controller: 'order', what: 'operator view without token', method: 'GET', path: 'v3/orders/event-poller/dead-letters', expect: clientError },
      { controller: 'order', what: 'sync of a malformed tx hash', method: 'PUT', path: 'v3/orders/sync/1868/0xzz', body: '{}', expect: clientError },
      { controller: 'collection', what: 'validation: unknown time range', method: 'GET', path: 'v3/collections/trading-board?timeRange=bogus&page=1&limit=10', expect: (s) => s === 400, mentions: 'timeRange' },
      { controller: 'collection', what: 'edit without session', method: 'PUT', path: 'v3/collections/x', body: '{}', expect: clientError },
      { controller: 'asset', what: 'validation: bad contract address', method: 'GET', path: `v3/assets/soneium/0xzz/1`, expect: (s) => s === 400, mentions: 'contractAddress' },
      { controller: 'asset', what: 'fetch without session', method: 'POST', path: 'v3/assets/fetch', body: '{}', expect: clientError },
      { controller: 'auth', what: 'sign-in with a message that is not EIP-4361', method: 'POST', path: 'v3/auth/web3/sign-in', body: JSON.stringify({ address: '0x0000000000000000000000000000000000000001', message: 'x', signature: '0x12', chainFamily: 'ETH' }), expect: clientError },
      { controller: 'auth', what: 'me without session', method: 'GET', path: 'v3/auth/accounts/me', expect: (s) => s === 401 },
      { controller: 'explore', what: 'daily assets without session', method: 'GET', path: 'v3/explore/assets-by-daily', expect: (s) => s === 401 },
      // review 6, decision 61: page / limit are optional (defaults page 1, limit 20); a limit that is not a positive integer is still a 400 (X23)
      { controller: 'explore', what: 'validation: limit not a positive integer', method: 'GET', path: 'v3/explore/collections?keywords=x&limit=abc', expect: (s) => s === 400, mentions: 'limit' },
      { controller: 'account', what: 'profile edit without session', method: 'PUT', path: 'v3/accounts/profile', body: '{"username":"x"}', expect: (s) => s === 401 },
      { controller: 'wallet', what: 'unknown username', method: 'GET', path: "v3/wallets/'", expect: clientError },
    ]);
    expect(found).toEqual([]);
  });

  it('database errors and our own runtime errors', async () => {
    const found = await walk([
      // a non-uuid id reached Postgres: "invalid input syntax for type uuid"
      { controller: 'asset', what: 'non-uuid asset id', method: 'GET', path: 'v3/assets/not-a-uuid', expect: anyError },
      // "invalid input syntax for type integer"
      { controller: 'contract', what: 'non-numeric chain in all-assets', method: 'GET', path: 'v3/contracts/0xzz/all-assets', expect: anyError },
      // (review 4, W6 H3: only keys the DTOs declare, so that the handler is reached)
      // "syntax error at or near \"limit\"" for any slug
      { controller: 'explore', what: 'simple asset list by collection', method: 'GET', path: 'v3/explore/assets/simple?page=1&limit=2&collectionSlugs=x', expect: (s) => s < 600 },
      // TypeError text: "Cannot read properties of undefined (reading 'toLowerCase')"
      { controller: 'collection', what: 'floor price of an unknown contract', method: 'GET', path: `v3/collections/order/floor-price?chainId=${chainId}&contractAddress=0x0000000000000000000000000000000000000abc`, expect: (s) => s < 600 },
      // TypeError text: "Cannot destructure property 'accounts' …"
      { controller: 'account', what: 'owners of an unknown token', method: 'GET', path: `v3/accounts/list/by-asset?chainId=${chainId}&contractAddress=0x0000000000000000000000000000000000000abc&tokenId=zz&page=1&limit=10`, expect: (s) => s < 600 },
      // a plain 500
      { controller: 'trait', what: 'traits of an unknown collection', method: 'GET', path: "v3/traits?collectionSlug='", expect: (s) => s < 600 },
      { controller: 'trait', what: 'owned traits without wallet', method: 'GET', path: 'v3/traits/account-owned?collectionSlug=x', expect: (s) => s < 600 },
    ]);
    expect(found).toEqual([]);
  });

  it('the RPC endpoint down: no URL, node text or error object in any answer', async () => {
    const offer = await signedOfferBody();
    const since = new Date().toISOString();
    await rpcFault.add({ client: 'api', action: 'fail', error: NODE_DOWN });
    try {
      // the status route is cached for 10 s: let the healthy answer expire
      await sleep(11_000);
      const found = await walk([
        { controller: 'order', what: 'create an order', method: 'POST', path: 'v3/orders', body: offer, expect: anyError },
        { controller: 'order', what: 'bulk create', method: 'POST', path: 'v3/orders/bulk', body: `[${offer}]`, expect: anyError },
        { controller: 'order', what: 'sync a transaction', method: 'PUT', path: `v3/orders/sync/${chainId}/${HASH}`, body: '{}', expect: anyError },
        { controller: 'order', what: 'poller status', method: 'GET', path: 'v3/orders/event-poller/status', expect: (s) => s < 600 },
        { controller: 'asset', what: 'sync an unknown token', method: 'POST', path: `v3/assets/soneium/${COLLECTION}/${UNKNOWN_TOKEN}/sync`, body: '{}', expect: (s) => s < 600 },
        { controller: 'collection', what: 'owner of a collection', method: 'GET', path: 'v3/collections/x/owner', expect: (s) => s < 600 },
        { controller: 'contract', what: 'unknown contract', method: 'GET', path: `v3/contracts/${chainId}/0x0000000000000000000000000000000000000abc`, expect: (s) => s < 600 },
      ]);
      expect(found).toEqual([]);
    } finally {
      await rpcFault.clear();
    }
    // the log keeps the detail, but URLs are cut down to their host
    const log = containerLog(API_CONTAINER, since);
    expect(log.length).toBeGreaterThan(0);
    expect(secretsIn(log)).toEqual([]);
  });

  /**
   * U21 (review 4): a warn line of getBestCollectionOffer pasted the raw
   * ethers error, whose text carried the node's keyed URL, into the API log;
   * the old check above saw it only when that path happened to run during
   * the outage (flaky). Here every chain-reading path is made to run while
   * every process's RPC is down, each one is proven to have run by its own
   * log line, and the logs of all three server processes are searched.
   * The fix is in the logger (apps/server/src/core/log), not in the call
   * sites: whatever a call site logs is redacted.
   */
  it('U21: every chain-reading path runs during the outage and no log of any process carries the key or a node URL', async () => {
    const bidder = wallets.bidder;
    await fundForOffer(bidder, parseEther('0.0001'));
    const offer = await signedOffer(240);
    const stored = await call({ method: 'POST', path: 'v3/orders', body: offer.body });
    expect(stored.status, stored.text.slice(0, 300)).toBeLessThan(300);
    const [row] = sql(`select id, status from seaport_order where hash = '${offer.hash.toLowerCase()}'`);
    expect(row?.[1], 'the collection offer is stored active').toBe('active');
    const orderId = row[0];
    // a success answer about that order (U1: `debug` in the certification)
    await call({
      method: 'POST',
      path: 'v3/orders/certification',
      body: JSON.stringify([{ hash: offer.hash, exchangeAddress: SEAPORT_ADDRESS.toLowerCase(), chainId: `${chainId}` }]),
    });

    const since = new Date(Date.now() - 1000).toISOString();
    for (const client of ['api', 'poller', 'nft'] as const) {
      await rpcFault.add({ client, action: 'fail', error: NODE_DOWN });
    }
    let logs: Record<string, string> = {};
    try {
      // best-collection-offer revalidate (the U21 line): neither the force
      // window nor the per-order throttle may skip it
      redisDel(`order:revalidate:${orderId}`, `collection:best:collection_offer:${COLLECTION_SLUG}:force`);
      await call({ method: 'GET', path: `v3/orders/collection-offer?slug=${encodeURIComponent(COLLECTION_SLUG)}&force=true` });
      // order revalidate (GET orders/sync re-derives one order from the chain)
      redisDel(`order:revalidate:${orderId}`);
      await call({ method: 'GET', path: `v3/orders/sync?hash=${offer.hash}&chainId=${chainId}&exchangeAddress=${SEAPORT_ADDRESS.toLowerCase()}` });
      // order sync by transaction hash
      await call({ method: 'PUT', path: `v3/orders/sync/${chainId}/${HASH}`, body: '{}' });
      // metadata fetch of a token the server does not know (tokenURI read)
      await call({ method: 'POST', path: `v3/assets/soneium/${COLLECTION}/${UNKNOWN_TOKEN}/sync`, body: '{}' });

      // each path proves it ran by its own log line; the pollers' rounds
      // run on their own schedule, so wait for theirs
      await waitFor(
        'every chain-reading path to log its failure',
        async () => {
          logs = Object.fromEntries(CONTAINERS.map((c) => [c, containerLog(c, since)]));
          return PATHS.every((p) => p.pattern.test(logs[p.container]));
        },
        { timeoutMs: 90_000, intervalMs: 3000 },
      ).catch(() => undefined);
    } finally {
      await rpcFault.clear();
    }
    logs = Object.fromEntries(CONTAINERS.map((c) => [c, containerLog(c, since)]));
    try {
      const missing = PATHS.filter((p) => !p.pattern.test(logs[p.container])).map(
        (p) => `${p.name} (${p.container}: ${p.pattern})`,
      );
      const leaks = CONTAINERS.flatMap((c) => secretsIn(logs[c]).map((line) => `${c}: ${line}`));
      expect({ notRun: missing, leaks }).toEqual({ notRun: [], leaks: [] });
    } finally {
      await cancelOnChain(bidder, offer.components);
    }
  });

  it('B1: every API request of the suite goes through the checked fetch', () => {
    expect(responseGuardInstalled()).toBe(true);
    expect(globalThis.fetch.name).toBe('fetch');
    // no second HTTP client that would step around the guard
    const root = path.resolve(process.env.E2E_REPO_ROOT ?? '.', 'e2e');
    const offenders: string[] = [];
    for (const dir of ['tests', 'helpers']) {
      for (const file of fs.readdirSync(path.join(root, dir))) {
        if (!/\.(ts|mts|js|mjs)$/.test(file)) continue;
        // the proxy is a server, not a client of the API
        if (file === 'rpc-proxy.mjs') continue;
        let text = fs.readFileSync(path.join(root, dir, file), 'utf8');
        // review 6, X3: 11-frontend sends un-normalised paths (`%2e%2e`, which
        // fetch would resolve away) to the FRONTEND with node:http; allowed
        // only in that one shape (one call, host taken from frontendUrl).
        // Its API requests still use the checked fetch.
        if (file === '11-frontend.test.ts') {
          const rawFrontendGet =
            text.split('httpRequest(').length === 2 &&
            text.includes("const url = new URL(frontendUrl);\n      const req = httpRequest(");
          // (the import text is split so this file does not match its own rule)
          if (rawFrontendGet) text = text.replace('import { request as httpRequest } from ' + "'node:http';", '');
        }
        if (/from ['"](axios|got|undici|node-fetch|superagent|node:https?|https?)['"]|require\(['"](axios|undici|node:https?|https?)['"]\)|['"]curl['"]|\bwget\b/.test(text)) {
          offenders.push(`${dir}/${file}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it('B1: the guard flags what U1 returned and passes our own answers', () => {
    // POST orders/certification on the baseline: 200 with a Postgres error in `debug`
    expect(
      answerProblems(
        JSON.stringify([{ certification: { isOrderFind: true, debug: 'SequelizeDatabaseError: invalid input syntax for type uuid: ""' } }]),
      ).length,
    ).toBeGreaterThan(0);
    expect(answerProblems(JSON.stringify({ result: { error: { name: 'Error', message: 'x', stack: 'Error: x' } } })).length).toBeGreaterThan(0);
    expect(answerProblems('{"message":"SELECT \\"id\\" FROM \\"seaport_order\\" WHERE \\"hash\\" = 1"}').length).toBeGreaterThan(0);
    expect(answerProblems('{"message":"    at OrderService.x (/app/dist/main.js:1:2)"}').length).toBeGreaterThan(0);
    expect(answerProblems('{"message":"failed","reason":"http://rpc-proxy:8545/api"}').length).toBeGreaterThan(0);
    expect(answerProblems('{"note":"see https://example.com/x"}').length).toBeGreaterThan(0);
    expect(answerProblems('{"code":"22P02"}').length).toBeGreaterThan(0);
    // fine: a media URL from metadata, our error answer, a plain list
    expect(answerProblems('{"imageUrl":"https://ipfs.io/ipfs/Qm1","externalUrl":"https://example.com"}')).toEqual([]);
    expect(
      answerProblems('{"statusCode":400,"code":"BAD_REQUEST","message":["sortBy must be one of: price"],"error":"Bad Request","correlationId":"x"}'),
    ).toEqual([]);
    expect(answerProblems('{"orders":[],"count":0}')).toEqual([]);
  });
});

const STACK = process.env.E2E_PROJECT ?? 'lootex-e2e';
const API_CONTAINER = `${STACK}-backend-api-1`;
const CONTAINERS = [
  API_CONTAINER,
  `${STACK}-event-poller-1`,
  `${STACK}-event-poller-nft-transfer-1`,
] as const;
const COLLECTION_SLUG = `soneium:${COLLECTION}`;

/**
 * The chain-reading paths and the log line each writes when its read
 * failed. The currency price feed is not here: it reads Ethereum mainnet
 * (PRICE_FEED_RPC_URL, not the rpc-proxy) on a 5-minute cron; the logger
 * unit test covers its ethers error shape (apps/server/src/core/log).
 */
const PATHS: { name: string; container: (typeof CONTAINERS)[number]; pattern: RegExp }[] = [
  // review 8 Z11 / A2: an RPC failure of the re-check is no longer logged
  // and skipped at the call site; it propagates (503) and is logged by
  // getBestCollectionOffer's own handler - the same path, a different line
  { name: 'best collection offer revalidate', container: API_CONTAINER, pattern: /getBestCollectionOffer: revalidate|get best collection offer error/ },
  { name: 'order revalidate (GET orders/sync)', container: API_CONTAINER, pattern: /GET orders\/sync|syncOrderByHash|revalidate.*(failed|not)/i },
  { name: 'order sync by transaction hash', container: API_CONTAINER, pattern: /RpcService getTransactionReceipt|PUT orders\/sync\/:chainId\/:txHash|syncSeaportOrderByTxHash/ },
  { name: 'metadata fetch of an unknown token', container: API_CONTAINER, pattern: new RegExp(`${UNKNOWN_TOKEN}`) },
  { name: 'Seaport poller round', container: `${STACK}-event-poller-1`, pattern: /RPC Error|poll failed/ },
  { name: 'NFT poller round', container: `${STACK}-event-poller-nft-transfer-1`, pattern: /RPC Error|failed/ },
];

/**
 * Log lines that disclose the fake node's key or an RPC URL beyond its host:
 * the key in any form, the node's URL, and the configured endpoints with
 * their path (http://rpc-proxy:8545/api — the path is where a provider key
 * lives).
 */
const secretsIn = (log: string): string[] =>
  log
    .split('\n')
    .filter((line) => /E2EKEY|rpc\.example\/|rpc-proxy:8545\/|apikey=[^<\s*]/i.test(line))
    .map((line) => line.slice(0, 400));

/** a container's log since `since` (ISO time); '' when docker is not reachable */
const containerLog = (container: string, since: string): string => {
  try {
    return execFileSync('docker', ['logs', container, '--since', since], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 256 * 1024 * 1024,
    });
  } catch (error: any) {
    return `${error?.stdout ?? ''}${error?.stderr ?? ''}`;
  }
};

const redisDel = (...keys: string[]) => compose('exec', '-T', 'redis', 'redis-cli', 'DEL', ...keys);

/** WETH balance and Seaport allowance for an offer of `amount`. */
const fundForOffer = async (w: Wallet, amount: bigint) => {
  const owner = addressOf(w);
  if ((await wethBalance(owner)) < amount) await wrapEth(w, '0.001');
  const allowance = await publicClient.readContract({
    address: WETH.address,
    abi: erc20Abi,
    functionName: 'allowance',
    args: [owner, SEAPORT_ADDRESS],
  });
  if (allowance < amount) {
    const hash = await w.writeContract({
      address: WETH.address,
      abi: erc20Abi,
      functionName: 'approve',
      args: [SEAPORT_ADDRESS, maxUint256],
    });
    await publicClient.waitForTransactionReceipt({ hash });
  }
};

/** Seaport.cancel of the scenario's own offer (the poller closes it). */
const cancelOnChain = async (w: Wallet, c: OrderComponents) => {
  const raw = c as unknown as Record<string, any>;
  const item = (i: Record<string, any>) => ({
    itemType: Number(i.itemType),
    token: i.token,
    identifierOrCriteria: BigInt(i.identifierOrCriteria),
    startAmount: BigInt(i.startAmount),
    endAmount: BigInt(i.endAmount),
    ...(i.recipient ? { recipient: i.recipient } : {}),
  });
  const hash = await w.writeContract({
    address: SEAPORT_ADDRESS,
    abi: SEAPORT_1_6_ABI,
    functionName: 'cancel',
    args: [
      [
        {
          offerer: raw.offerer,
          zone: raw.zone,
          offer: raw.offer.map(item),
          consideration: raw.consideration.map(item),
          orderType: Number(raw.orderType),
          startTime: BigInt(raw.startTime),
          endTime: BigInt(raw.endTime),
          zoneHash: raw.zoneHash,
          salt: BigInt(raw.salt),
          conduitKey: raw.conduitKey,
          counter: BigInt(raw.counter),
        },
      ],
    ] as never,
  });
  await publicClient.waitForTransactionReceipt({ hash });
};
