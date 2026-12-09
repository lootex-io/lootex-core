/**
 * Review 8, Z13 (and Z5 / A4): the decision-58 start-up job switches off the
 * creator fee of a collection whose stored recipient the deny-list refuses
 * and PURGES the cached answers that carry the fee settings (as found it did
 * not: the asset / collection answers kept the old fee for up to 24 h). A
 * purge the cache store did not take is owed: the job reports itself
 * incomplete (retried by the runner) and the next run - in this process or
 * after a restart (`previous.purgeOwed`, kept in startup_job) - purges.
 */
import { creatorFeeRecipientJob } from './marketplace-contracts';

const CONTRACT = '0x00000000000000000000000000000000000000cc';
const USDC = '0x00000000000000000000000000000000000000ee';

type Db = Parameters<typeof creatorFeeRecipientJob>[0]['sequelize'];
const fakeDb = (collections: { id: string; slug: string; recipient: string; on: boolean }[]): Db => ({
  query: jest.fn(async (sql: string, options?: { replacements?: Record<string, unknown> }) => {
    if (/FROM currency c/.test(sql)) return [{ address: USDC }];
    if (/FROM collections\s+WHERE chain_id/.test(sql)) {
      return collections
        .filter((c) => c.on)
        .map((c) => ({ id: c.id, slug: c.slug, recipient: c.recipient, contractAddress: CONTRACT }));
    }
    if (/UPDATE collections SET is_creator_fee = false/.test(sql)) {
      const row = collections.find((c) => c.id === options?.replacements?.id && c.on);
      if (!row) return [];
      row.on = false;
      return [{ row_id: row.id }];
    }
    throw new Error(`unexpected SQL ${sql.slice(0, 60)}`);
  }),
}) as unknown as Db;

const cacheStore = (answers = true) => ({
  delByPattern: jest.fn(async (_pattern: string) => 3),
  healthCheck: jest.fn(async () => answers),
  enabled: true,
});

const run = (job: ReturnType<typeof creatorFeeRecipientJob>, previous: Record<string, unknown> = {}) =>
  job.run({ run: { signal: new AbortController().signal, check: () => undefined }, firstRunHere: true, previous });

describe('Z13: the decision-58 start-up job purges the cached fee answers', () => {
  it('a refused stored recipient: fee switched off and every fee-carrying answer purged', async () => {
    const db = fakeDb([{ id: 'c1', slug: 'refused', recipient: USDC, on: true }]);
    const cache = cacheStore();
    const result = await run(creatorFeeRecipientJob({ sequelize: db, responseCache: cache, logger: { warn: jest.fn() } }));
    expect(result).toEqual({ progress: { disabled: 1, purgedAnswers: 6 } });
    expect(cache.delByPattern.mock.calls.map(([p]) => p)).toEqual(['CacheOrQueue:Asset-Api:*', 'CacheOrQueue:Collection-Api:*']);
  });

  it('nothing switched off: no purge (the caches stay warm)', async () => {
    const cache = cacheStore();
    const result = await run(
      creatorFeeRecipientJob({ sequelize: fakeDb([]), responseCache: cache, logger: { warn: jest.fn() } }),
    );
    expect(result).toEqual({ progress: { disabled: 0 } });
    expect(cache.delByPattern).not.toHaveBeenCalled();
  });

  it('the cache store did not answer: incomplete, purge owed; the next run (nothing left to switch off) purges', async () => {
    const db = fakeDb([{ id: 'c1', slug: 'refused', recipient: USDC, on: true }]);
    const down = cacheStore(false);
    const first = await run(creatorFeeRecipientJob({ sequelize: db, responseCache: down, logger: { warn: jest.fn() } }));
    expect(first).toMatchObject({ complete: false, progress: { disabled: 1, purgeOwed: true } });
    const up = cacheStore(true);
    const second = await run(
      creatorFeeRecipientJob({ sequelize: db, responseCache: up, logger: { warn: jest.fn() } }),
      (first as { progress: Record<string, unknown> }).progress,
    );
    expect(second).toEqual({ progress: { disabled: 0, purgedAnswers: 6 } });
    expect(up.delByPattern).toHaveBeenCalledTimes(2);
  });
});
