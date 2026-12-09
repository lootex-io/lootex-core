/**
 * Fast half of the client contract (review 5, GAP 1a): no server needed.
 *
 * - every endpoint function of `createApiClient` has samples in
 *   CLIENT_REQUESTS (and nothing there names a function that is gone);
 * - every sample, run against a recording fetch, sends a request whose route
 *   exists in the server's route matrix (e2e/fixtures/route-matrix.json,
 *   generated from the controllers and kept fresh by the server's
 *   route-matrix.spec.ts) and whose query / body keys are all declared by
 *   that route: an undeclared key is a 400 on the real server;
 * - every value of the client's option constants is sent by some sample.
 *
 * e2e/tests/30-client-contract.test.ts sends the same samples to the running
 * API and checks the answers.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  ACTIVITY_TABS,
  ASSET_SORT_OPTIONS,
  ORDER_STATUS_OPTIONS,
} from '@/features/collection-browser/query-params';
import { TRADING_BOARD_TABS } from '@/features/collections/query-params';
import { RECEIVED_OFFER_TYPES } from '@/features/user-browser/offers/query-params';
import { createApiClient } from '@/sdk/api/api-client';
import { ASSET_ORDER_STATUSES, ASSET_SORT_KEYS } from '@/sdk/api/endpoints/asset';
import {
  COLLECTION_SORT_KEYS,
  COLLECTION_TRADING_DAYS,
  TRADING_BOARD_TIME_RANGES,
} from '@/sdk/api/endpoints/collection';
import {
  OFFER_TYPES,
  ORDER_CATEGORIES,
  ORDER_HISTORY_CATEGORIES,
  ORDER_SORT_ATTRIBUTES,
  ORDER_SORT_DIRECTIONS,
} from '@/sdk/api/endpoints/order';
import { createLootexClient } from '@/sdk/client/index';
import { CLIENT_REQUESTS, type ContractFixtures } from './client-requests';

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MATRIX: {
  routes: {
    key: string;
    verb: string;
    path: string;
    bodyIsList: boolean;
    fields: { name: string; in: 'query' | 'path' | 'body' }[];
  }[];
} = JSON.parse(
  readFileSync(path.resolve(SRC, '../../../e2e/fixtures/route-matrix.json'), 'utf8'),
);

const BASE = 'http://contract.test/api';
const api = createApiClient({ client: createLootexClient({ baseUrl: BASE }) });

type Sent = { endpoint: string; sample: string; method: string; path: string; query: URLSearchParams; body: unknown };
const sent: Sent[] = [];
let current = { endpoint: '', sample: '' };

const fx: ContractFixtures = {
  chainId: 1868,
  collection: '0x00000000000000000000000000000000000000c1',
  slug: 'soneium:0x00000000000000000000000000000000000000c1',
  tokenId: '1',
  assetId: 'soneium/0x00000000000000000000000000000000000000c1/1',
  unusedContractId: 'soneium/0x00000000000000000000000000000000000000c2',
  exchangeAddress: '0x00000000000000000000000000000000000000e1',
  wallet: '0x00000000000000000000000000000000000000a1',
  username: 'someone',
  listingHash: `0x${'1'.repeat(64)}`,
  txHash: `0x${'2'.repeat(64)}`,
  trait: { traitType: 'Hat', value: 'Red' },
  // the order bodies are built by the marketplace SDK (sell modal); the e2e
  // half sends them
  listOne: async () => undefined,
  listMany: async () => undefined,
  signIn: (client) =>
    client.auth.signIn({ address: fx.wallet, message: 'm', signature: '0x00' }),
};

beforeAll(async () => {
  vi.stubGlobal('fetch', async (request: Request) => {
    const url = new URL(request.url);
    const text = await request.text();
    sent.push({
      ...current,
      method: request.method,
      path: url.pathname.replace(/^\/api\//, 'api/'),
      query: url.searchParams,
      body: text ? JSON.parse(text) : undefined,
    });
    return new Response(JSON.stringify({ challenge: 'c', traits: {} }), { status: 200 });
  });
  for (const [endpoint, samples] of Object.entries(CLIENT_REQUESTS)) {
    for (const sample of samples) {
      current = { endpoint, sample: sample.label };
      await sample.send(api, fx);
    }
  }
});
afterAll(() => vi.unstubAllGlobals());

const routeOf = (method: string, p: string) => {
  const segments = p.split('/');
  const candidates = MATRIX.routes.filter((r) => {
    const parts = r.path.split('/');
    return (
      r.verb === method &&
      parts.length === segments.length &&
      parts.every((part, i) => part.startsWith(':') || part === segments[i])
    );
  });
  // the most specific route wins (static segments over parameters)
  const statics = (r: (typeof candidates)[number]) =>
    r.path.split('/').filter((s) => !s.startsWith(':')).length;
  return candidates.sort((a, b) => statics(b) - statics(a))[0];
};

const topKey = (key: string) => key.split('[')[0];

describe('GAP 1a: the client sends only requests the server declares', () => {
  it('every endpoint function of the API client has samples, and only those', () => {
    const endpoints = Object.entries(api)
      .filter(([group]) => group !== 'request')
      .flatMap(([group, fns]) => Object.keys(fns as object).map((fn) => `${group}.${fn}`))
      .sort();
    expect(Object.keys(CLIENT_REQUESTS).sort()).toEqual(endpoints);
    const empty = Object.entries(CLIENT_REQUESTS).filter(([, s]) => s.length === 0);
    expect(empty.map(([name]) => name)).toEqual([]);
  });

  it('every request goes to a route of the server and uses only its declared keys', () => {
    expect(sent.length).toBeGreaterThan(100);
    const problems: string[] = [];
    for (const r of sent) {
      const route = routeOf(r.method, r.path);
      const who = `${r.endpoint} (${r.sample}): ${r.method} ${r.path}`;
      if (!route) {
        problems.push(`${who}: no such route`);
        continue;
      }
      const declared = (where: 'query' | 'body') =>
        new Set(route.fields.filter((f) => f.in === where).map((f) => f.name.split(/[.[]/)[0]));
      const query = declared('query');
      for (const key of new Set([...r.query.keys()].map(topKey))) {
        if (!query.has(key)) problems.push(`${who}: query key ${key} is not declared`);
      }
      if (r.body !== undefined) {
        const body = declared('body');
        const items = route.bodyIsList ? (r.body as unknown[]) : [r.body];
        if (route.bodyIsList !== Array.isArray(r.body)) {
          problems.push(`${who}: body ${Array.isArray(r.body) ? 'is' : 'is not'} a list`);
        }
        for (const item of items) {
          for (const key of Object.keys((item ?? {}) as object)) {
            if (!body.has(key)) problems.push(`${who}: body key ${key} is not declared`);
          }
        }
      }
    }
    expect(problems).toEqual([]);
  });

  it('every value of the option constants is sent', () => {
    const values = (endpointPath: string, key: string) =>
      new Set(
        sent
          .filter((r) => r.path === endpointPath)
          .flatMap((r) =>
            [...r.query.entries()].filter(([k]) => topKey(k) === key).map(([, v]) => v),
          ),
      );
    const missing: string[] = [];
    const need = (what: string, have: Set<string>, wanted: readonly string[]) => {
      for (const value of wanted) if (!have.has(value)) missing.push(`${what}: ${value}`);
    };
    need('explore/assets sortBy', values('api/v3/explore/assets', 'sortBy'), [
      ...ASSET_SORT_KEYS,
      ...ASSET_SORT_OPTIONS.map((o) => o.value),
    ]);
    need('explore/assets orderStatus', values('api/v3/explore/assets', 'orderStatus'), [
      ...ASSET_ORDER_STATUSES,
      ...ORDER_STATUS_OPTIONS.map((o) => o.value).filter((v) => v !== 'all'),
      ...RECEIVED_OFFER_TYPES,
    ]);
    need('explore/collections sortBy', values('api/v3/explore/collections', 'sortBy'), COLLECTION_SORT_KEYS);
    need(
      'explore/collections tradingDays',
      values('api/v3/explore/collections', 'tradingDays'),
      COLLECTION_TRADING_DAYS,
    );
    need('trading-board timeRange', values('api/v3/collections/trading-board', 'timeRange'), [
      ...TRADING_BOARD_TIME_RANGES,
      ...TRADING_BOARD_TABS.map((t) => t.value),
    ]);
    need('orders sortBy attribute', values('api/v3/orders', 'sortBy'), ORDER_SORT_ATTRIBUTES);
    need('orders sortBy direction', values('api/v3/orders', 'sortBy'), ORDER_SORT_DIRECTIONS);
    need('orders category', values('api/v3/orders', 'category'), ORDER_CATEGORIES);
    need('orders offerType', values('api/v3/orders', 'offerType'), OFFER_TYPES);
    need('orders/history category', values('api/v3/orders/history', 'category'), [
      ...ORDER_HISTORY_CATEGORIES,
      ...ACTIVITY_TABS.flatMap((t) => t.categories),
    ]);
    expect(missing).toEqual([]);
  });
});
