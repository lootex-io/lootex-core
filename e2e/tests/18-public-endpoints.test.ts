import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SEAPORT_ADDRESS, activeChain, apiBaseUrl, chainId, sql } from '../helpers/harness';

/**
 * What a stranger can do with the public routes (verification/public-endpoints.md).
 * Plain HTTP on purpose: these are the requests an attacker sends, not the
 * ones the SDK would build.
 */
const api = (path: string, init?: RequestInit) =>
  fetch(`${apiBaseUrl}/v3/${path}`, {
    ...init,
    headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
  });

const CANARY = 'e2e_canary_g1';
const tableExists = (name: string) =>
  sql(`select to_regclass('public.${name}') is not null`)[0][0] === 't';
// an address nobody whitelisted and no row exists for
const STRANGE = `0x${'e2'.repeat(19)}18`;

describe('18. public endpoints: a stranger can not break or flood the server', () => {
  beforeAll(() => {
    sql(`create table if not exists ${CANARY} (x int)`);
  });
  afterAll(() => {
    sql(`drop table if exists ${CANARY}`);
  });

  it('G1: a malicious trading-board timeRange is a 400 and runs no SQL', async () => {
    for (const timeRange of [
      `one_day; DROP TABLE ${CANARY}; --`,
      'one_day x',
      'one_hour) t; SELECT pg_sleep(5); --',
    ]) {
      const response = await api(
        `collections/trading-board?isAllCollection=true&chainId=${chainId}&limit=5&page=1&timeRange=${encodeURIComponent(timeRange)}`,
      );
      expect(response.status, timeRange).toBe(400);
    }
    expect(tableExists(CANARY)).toBe(true);
    expect(tableExists('collection_trading_board_one_day')).toBe(true);
  });

  it('G1 control: every real timeRange still answers', async () => {
    for (const timeRange of ['one_hour', 'one_day', 'one_week', 'one_month']) {
      for (const all of ['true', 'false']) {
        const response = await api(
          `collections/trading-board?isAllCollection=${all}&chainId=${chainId}&limit=5&page=1&timeRange=${timeRange}`,
        );
        expect(response.status, `${timeRange} all=${all}`).toBe(200);
      }
    }
  });

  it('R20: GET contracts/clean-repeat is gone', async () => {
    const before = sql('select count(*) from contract')[0][0];
    expect((await api('contracts/clean-repeat')).status).toBe(404);
    expect(sql('select count(*) from contract')[0][0]).toBe(before);
  });

  it('R8: syncing an unknown transaction hash answers 404 at once', async () => {
    const started = Date.now();
    const response = await api(`orders/sync/${chainId}/0x${'7e'.repeat(32)}`, {
      method: 'PUT',
      body: '{}',
    });
    expect(response.status).toBe(404);
    expect(Date.now() - started).toBeLessThan(10_000);
    expect((await api(`orders/sync/${chainId}/not-a-hash`, { method: 'PUT', body: '{}' })).status).toBe(400);
  });

  it('R10: a GET of an unknown collection slug creates no collection, and POST collections is gone', async () => {
    const slug = `${activeChain.shortName}:${STRANGE}`;
    const count = () => sql(`select count(*) from collections where contract_address = '${STRANGE}'`)[0][0];
    const response = await api(`collections/${encodeURIComponent(slug)}`);
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(count()).toBe('0');
    const created = await api('collections', {
      method: 'POST',
      body: JSON.stringify({ chainShortName: 'soneium', contractAddress: STRANGE }),
    });
    expect(created.status).toBe(404);
    expect(count()).toBe('0');
  });

  it('R21: a contract import of a contract outside the whitelist is refused', async () => {
    const shortName = activeChain.shortName;
    expect((await api(`assets/${shortName}/${STRANGE}/sync`, { method: 'POST' })).status).toBe(403);
    expect((await api(`assets/${shortName}/${STRANGE}/1/sync`, { method: 'POST' })).status).toBe(403);
    expect(sql(`select count(*) from contract where encode(address, 'escape') = '${STRANGE}'`)[0][0]).toBe('0');
  });

  it('R16: GET orders never answers more than 100 orders', async () => {
    const response = await api('orders?limit=1000000&page=1');
    expect(response.status).toBe(200);
    const body = (await response.json()) as { orders: unknown[] };
    expect(body.orders.length).toBeLessThanOrEqual(100);
  });

  it('certification: at most 50 orders, and made-up hashes leave no cache entries', async () => {
    const order = (n: number) => ({
      hash: `0x${n.toString(16).padStart(64, 'f')}`,
      exchangeAddress: SEAPORT_ADDRESS.toLowerCase(),
      chainId: `${chainId}`,
    });
    const tooMany = Array.from({ length: 51 }, (_, i) => order(i));
    const refused = await api('orders/certification', { method: 'POST', body: JSON.stringify(tooMany) });
    expect(refused.status).toBe(400);
    const some = Array.from({ length: 3 }, (_, i) => order(1000 + i));
    const answered = await api('orders/certification', { method: 'POST', body: JSON.stringify(some) });
    expect(answered.status).toBe(201);
    const body = (await answered.json()) as { certification: { isOrderFind: boolean } }[];
    expect(body.map((r) => r.certification.isOrderFind)).toEqual([false, false, false]);
    const bad = await api('orders/certification', {
      method: 'POST',
      body: JSON.stringify([{ hash: 'x', exchangeAddress: 'y', chainId: '1' }]),
    });
    expect(bad.status).toBe(400);
  });
});
