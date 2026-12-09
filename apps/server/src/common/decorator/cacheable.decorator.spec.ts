/**
 * G15: `@Cacheable` did not cache a method that returns nothing (or another
 * falsy value), so a cached public route such as `PUT assets/fetch` (returns
 * void) ran its whole RPC scan on every call.
 */
import { Cacheable } from './cacheable.decorator';

const fakeCache = () => {
  const store = new Map<string, unknown>();
  return {
    store,
    healthCheck: async () => true,
    getCache: async (key: string) => store.get(key),
    setCache: async (key: string, value: unknown) => {
      store.set(key, JSON.parse(JSON.stringify(value === undefined ? null : value)));
      return value;
    },
  };
};

class Work {
  calls = 0;
  // review 7, Y1: @Cacheable injects the cache store as `responseCache`
  responseCache: ReturnType<typeof fakeCache>;

  @Cacheable({ key: 'test:void', seconds: 60 })
  async nothing(_arg: string): Promise<void> {
    this.calls++;
  }

  @Cacheable({ key: 'test:false', seconds: 60 })
  async no(_arg: string): Promise<boolean> {
    this.calls++;
    return false;
  }

  @Cacheable({ key: 'test:value', seconds: 60 })
  async value(arg: string): Promise<{ arg: string }> {
    this.calls++;
    return { arg };
  }
}

const work = () => {
  const w = new Work();
  w.responseCache = fakeCache();
  return w;
};

describe('@Cacheable', () => {
  it('caches a method that returns undefined (one run per key and ttl)', async () => {
    const w = work();
    expect(await w.nothing('a')).toBeUndefined();
    expect(await w.nothing('a')).toBeUndefined();
    expect(w.calls).toBe(1);
    await w.nothing('b');
    expect(w.calls).toBe(2);
  });

  it('does not cache false / null (a transient miss is asked again)', async () => {
    const w = work();
    expect(await w.no('a')).toBe(false);
    expect(await w.no('a')).toBe(false);
    expect(w.calls).toBe(2);
  });

  it('still caches ordinary values', async () => {
    const w = work();
    expect(await w.value('a')).toEqual({ arg: 'a' });
    expect(await w.value('a')).toEqual({ arg: 'a' });
    expect(w.calls).toBe(1);
  });
});

/**
 * Review 4 (found by e2e 23 run twice within two minutes): a chain read that
 * failed returns undefined through @RpcCall; @Cacheable stored that for its
 * whole lifetime, so `PUT orders/sync/:chainId/:txHash` answered "transaction
 * not found" for two minutes after one failed receipt read. Chain reads now
 * pass `cacheUndefined: false`, and every @Cacheable of the RPC / gateway
 * services must.
 */
describe('cacheUndefined: false', () => {
  class Chain {
    calls = 0;
    responseCache = fakeCache();
    answer: { blockNumber: number } | undefined = undefined;

    @Cacheable({ key: 'test:receipt', seconds: 60, cacheUndefined: false })
    async receipt(_hash: string) {
      this.calls++;
      return this.answer;
    }
  }

  it('does not keep a failed (undefined) read, keeps a found one', async () => {
    const chain = new Chain();
    expect(await chain.receipt('0x1')).toBeUndefined();
    chain.answer = { blockNumber: 7 };
    expect(await chain.receipt('0x1')).toEqual({ blockNumber: 7 });
    expect(await chain.receipt('0x1')).toEqual({ blockNumber: 7 });
    expect(chain.calls).toBe(2);
  });

  it('every @Cacheable of the RPC and gateway services passes cacheUndefined: false', () => {
    const { readFileSync } = require('fs');
    const { join } = require('path');
    const root = join(__dirname, '../../core/third-party-api');
    const missing: string[] = [];
    for (const file of ['rpc/rpc.service.ts', 'gateway/gateway.service.ts']) {
      const text: string = readFileSync(join(root, file), 'utf8');
      for (const m of text.matchAll(/@Cacheable\(\{([\s\S]*?)\}\)/g)) {
        if (!/cacheUndefined:\s*false/.test(m[1])) {
          missing.push(`${file}:${text.slice(0, m.index).split('\n').length}`);
        }
      }
    }
    expect(missing).toEqual([]);
  });
});
