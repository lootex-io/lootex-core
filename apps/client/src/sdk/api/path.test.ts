import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApiClient } from './api-client';
import { InvalidPathSegmentError, apiPath, segment } from './path';

/**
 * Review 6, X3: a route parameter (a URL the visitor typed) must never become
 * raw path text of an API request. The SSR pages call these endpoints with
 * `params.slug` / `params.contractAddress` / … decoded by Next.js, so
 * `/collections/..%2Forders%2Fplatform-fee` arrived as the slug
 * `../orders/platform-fee`, and `/v3/collections/${slug}` requested
 * `/v3/orders/platform-fee` (with the SSR forward secret).
 *
 * Every dynamic endpoint is driven with every payload below; each call must
 * either be refused before any request (InvalidPathSegmentError) or request
 * exactly the route it names, with the value as ONE encoded segment.
 */
const BASE = 'http://api.test/api';

const recorded: string[] = [];
const recordingFetch = async (input: RequestInfo | URL) => {
  const url = input instanceof Request ? input.url : `${input}`;
  recorded.push(url);
  return new Response('{}', { status: 200 });
};

const api = () => {
  vi.stubGlobal('fetch', recordingFetch);
  return createApiClient({
    client: { baseUrl: BASE, customHeaders: {} } as never,
  });
};

afterEach(() => {
  vi.unstubAllGlobals();
  recorded.length = 0;
});

/** traversal and delimiter payloads, plain, encoded and double-encoded */
const TRAVERSAL_PAYLOADS = [
  '..',
  '.',
  '../orders/platform-fee',
  '..%2Forders%2Fplatform-fee',
  '..%2forders%2fplatform-fee',
  '%2e%2e',
  '%2E%2E%2Forders',
  '%252e%252e%252forders',
  '..%252Forders',
  '.%2e',
  '%2e.',
  'a/b',
  'x?limit=1',
  'x#frag',
  'x%3Fa%3D1',
  'x%23y',
  '..\\orders',
  '%5c..%5corders',
  '',
  ' ',
  'a b',
  'x\u0000',
  '/v3/orders',
];

const VALID = {
  slug: 'soneium:0xfc8e7bda94874f6baa591dd70af0fda1fca201ab',
  chain: 'soneium',
  address: '0xfc8e7bda94874f6baa591dd70af0fda1fca201ab',
  tokenId: '42',
  txHash: `0x${'ab'.repeat(32)}`,
} as const;

/** every endpoint that takes a value into its path, one payload slot at a time */
const DYNAMIC: Record<string, (bad: string) => Promise<unknown>> = {
  'collections.getCollection': (bad) => api().collections.getCollection(bad),
  'collections.getMetadata': (bad) => api().collections.getMetadata(bad),
  'collections.updateCollection': (bad) =>
    api().collections.updateCollection({ slug: bad, isCreatorFee: false }),
  'assets.getAsset chain': (bad) =>
    api().assets.getAsset({ chainShortName: bad, contractAddress: VALID.address, tokenId: VALID.tokenId }),
  'assets.getAsset contract': (bad) =>
    api().assets.getAsset({ chainShortName: VALID.chain, contractAddress: bad, tokenId: VALID.tokenId }),
  'assets.getAsset token': (bad) =>
    api().assets.getAsset({ chainShortName: VALID.chain, contractAddress: VALID.address, tokenId: bad }),
  'assets.getAsset id string': (bad) => api().assets.getAsset(bad),
  'assets.getAsset id string token': (bad) =>
    api().assets.getAsset(`${VALID.chain}/${VALID.address}/${bad}`),
  'assets.syncAsset': (bad) =>
    api().assets.syncAsset({ chainShortName: VALID.chain, contractAddress: VALID.address, tokenId: bad }),
  'assets.syncAsset id string': (bad) => api().assets.syncAsset(`${VALID.chain}/${bad}/1`),
  'assets.syncContractAssets': (bad) =>
    api().assets.syncContractAssets({ chainShortName: bad, contractAddress: VALID.address }),
  'assets.syncContractAssets id string': (bad) =>
    api().assets.syncContractAssets(`${VALID.chain}/${bad}`),
  'misc.syncTxHash hash': (bad) =>
    api().misc.syncTxHash({ chainId: 1868, txHash: bad as `0x${string}` }),
  'misc.syncTxHash chain': (bad) =>
    api().misc.syncTxHash({ chainId: bad as unknown as number, txHash: VALID.txHash }),
};

/** the routes these endpoints may reach: one segment per parameter */
const ALLOWED = [
  /^\/api\/v3\/collections\/[^/?#]+(\/simple)?$/,
  /^\/api\/v3\/assets\/[^/?#]+\/[^/?#]+\/[^/?#]+(\/sync)?$/,
  /^\/api\/v3\/assets\/[^/?#]+\/[^/?#]+\/sync$/,
  /^\/api\/v3\/orders\/sync\/[^/?#]+\/[^/?#]+$/,
];

describe('X3: route values never become raw API path text', () => {
  for (const [name, call] of Object.entries(DYNAMIC)) {
    for (const payload of TRAVERSAL_PAYLOADS) {
      it(`${name} with ${JSON.stringify(payload)}`, async () => {
        let error: unknown;
        try {
          await call(payload);
        } catch (e) {
          error = e;
        }
        if (error) {
          expect(error).toBeInstanceOf(InvalidPathSegmentError);
          expect(recorded).toEqual([]);
          return;
        }
        expect(recorded).toHaveLength(1);
        const url = new URL(recorded[0]);
        expect(url.search).toBe('');
        expect(url.hash).toBe('');
        expect(
          ALLOWED.some((route) => route.test(url.pathname)),
          `requested ${url.pathname}`,
        ).toBe(true);
        // no segment of the normalised path is a dot segment, and the
        // request path is what was built (fetch normalised nothing away)
        expect(url.pathname.split('/')).not.toContain('..');
        expect(url.pathname.toLowerCase()).not.toContain('%2e');
        expect(recorded[0]).toBe(`${url.origin}${url.pathname}`);
      });
    }
  }

  it('valid values reach their route as one encoded segment each', async () => {
    const client = api();
    await client.collections.getCollection(VALID.slug);
    await client.collections.getMetadata(VALID.slug);
    await client.assets.getAsset({
      chainShortName: VALID.chain,
      contractAddress: VALID.address,
      tokenId: VALID.tokenId,
    });
    await client.assets.getAsset(`${VALID.chain}/${VALID.address}/${VALID.tokenId}`);
    await client.assets.syncContractAssets(`${VALID.chain}/${VALID.address}`);
    await client.misc.syncTxHash({ chainId: 1868, txHash: VALID.txHash });
    expect(recorded.map((u) => new URL(u).pathname)).toEqual([
      `/api/v3/collections/${encodeURIComponent(VALID.slug)}`,
      `/api/v3/collections/${encodeURIComponent(VALID.slug)}/simple`,
      `/api/v3/assets/soneium/${VALID.address}/42`,
      `/api/v3/assets/soneium/${VALID.address}/42`,
      `/api/v3/assets/soneium/${VALID.address}/sync`,
      `/api/v3/orders/sync/1868/${VALID.txHash}`,
    ]);
  });
});

describe('apiPath / segment', () => {
  it('encodes each value as one segment after checking its pattern', () => {
    expect(apiPath('v3', 'collections', segment.slug('a:b'), 'simple')).toBe(
      '/v3/collections/a%3Ab/simple',
    );
    expect(apiPath('v3', 'assets', segment.tokenId(7n))).toBe('/v3/assets/7');
    expect(apiPath('v3', 'orders', 'sync', segment.chainId(1868))).toBe('/v3/orders/sync/1868');
  });

  it('refuses every traversal payload for every kind', () => {
    for (const make of Object.values(segment)) {
      for (const payload of TRAVERSAL_PAYLOADS) {
        expect(() => make(payload as never), `${payload}`).toThrow(InvalidPathSegmentError);
      }
    }
  });

  it('refuses values of the wrong pattern', () => {
    expect(() => segment.address('0x123')).toThrow(InvalidPathSegmentError);
    expect(() => segment.tokenId('-1')).toThrow(InvalidPathSegmentError);
    expect(() => segment.tokenId('01')).toThrow(InvalidPathSegmentError);
    expect(() => segment.tokenId('1e3')).toThrow(InvalidPathSegmentError);
    expect(() => segment.chainId('0x1')).toThrow(InvalidPathSegmentError);
    expect(() => segment.txHash('0x12')).toThrow(InvalidPathSegmentError);
    expect(() => segment.chainShortName('Soneium Mainnet')).toThrow(InvalidPathSegmentError);
    expect(() => segment.slug('x'.repeat(201))).toThrow(InvalidPathSegmentError);
    expect(() => segment.slug(undefined as never)).toThrow(InvalidPathSegmentError);
  });

  it('literal parts are fixed words only (a value must go through `segment`)', () => {
    for (const bad of ['..', 'a/b', 'a?b', '%2e', '', 'collections/x']) {
      expect(() => apiPath('v3', bad)).toThrow(InvalidPathSegmentError);
    }
  });
});

describe('createRequest refuses an unsafe path it did not build (the exposed `request`)', () => {
  it('dot segments, escaped dots / slashes, query, fragment, backslash', async () => {
    const client = api();
    for (const path of [
      '/v3/collections/../orders/platform-fee',
      '/v3/collections/%2e%2e/orders',
      '/v3/collections/..%2Forders',
      '/v3/collections/x?limit=1',
      '/v3/collections/x#y',
      '/v3/collections/..\\orders',
      '/v3//orders',
      'v3/orders',
      '/v3/collections/%252e%252e',
    ]) {
      await expect(client.request({ method: 'GET', path }), path).rejects.toBeInstanceOf(
        InvalidPathSegmentError,
      );
    }
    expect(recorded).toEqual([]);
    await client.request({ method: 'POST', path: '/v3/auth/web3/sign-in' });
    expect(recorded).toEqual([`${BASE}/v3/auth/web3/sign-in`]);
  });
});
