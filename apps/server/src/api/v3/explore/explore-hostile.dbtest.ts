import { QueryTypes } from 'sequelize';
import { Sequelize } from 'sequelize-typescript';
import { Collection, Contract } from '@/model/entities';
import { connectTestDb } from '@/test-support/db';
import { ExploreService } from './explore.service';

declare const describe: any, it: any, expect: any, beforeAll: any, afterAll: any;

/**
 * Review 3, e2e 21 after the rebuild: three SQL statements of the explore
 * asset lists failed on PostgreSQL for ordinary input (500):
 *  - `GET explore/assets/test?keywords=…`: `ae.asset_name` does not exist;
 *  - `GET explore/assets/simple?isVerified=…`: `c` not joined;
 *  - `GET explore/assets/simple?excludeUsername=…`: replacement missing.
 * Here the real statements run against the e2e database.
 */
describe('explore asset lists run on PostgreSQL (review 3)', () => {
  let sequelize: Sequelize;
  const failures: string[] = [];

  const service = () =>
    Object.assign(Object.create(ExploreService.prototype), {
      logger: { debug: () => 0, error: () => 0, warn: () => 0, log: () => 0 },
      configService: { get: () => 'test' },
      collectionRepository: Collection,
      contractRepository: Contract,
      sequelizeInstance: {
        query: async (sql: string, options: any) => {
          try {
            return await sequelize.query(sql, options);
          } catch (e: any) {
            failures.push(`${e.message} :: ${sql.slice(0, 200)}`);
            throw e;
          }
        },
      },
      exploreCoreService: { findAssetsByIds: async () => [], findAssetsSimpleByIds: async () => [] },
      traitService: {},
    }) as ExploreService;

  const base = { chainId: '1868', limit: 2, page: 1 } as any;

  beforeAll(async () => {
    sequelize = await connectTestDb();
  });
  afterAll(() => sequelize.close());

  it('explore/assets/test with keywords', async () => {
    for (const k of ["'", "\\'", '$$', '$1', '%', '_', '\\', 'a’b', 'abc', 'x'.repeat(200)]) {
      await service()
        .assetsTest({ ...base, keywords: [k] })
        .catch((e) => failures.push(`threw: ${e?.message}`));
    }
    expect(failures.splice(0)).toEqual([]);
  });

  /**
   * Review 4, U12: `keywords=0x\` reached `:address::bytea`, and `\` starts
   * an escape in bytea input: a 500 on GET explore/assets and
   * explore/assets/test (seen on the e2e stack running the baseline).
   */
  it('U12: a 0x keyword that is not an address answers empty, no error', async () => {
    for (const k of ['0x\\', '0x\\\\', '0x\\x', "0x'", '0xZZ', '0x' + 'f'.repeat(41)]) {
      for (const run of [
        () => service().assets({ ...base, keywords: [k] }),
        () => service().assetsTest({ ...base, keywords: [k] }),
      ]) {
        const res = await run().catch((e: any) => failures.push(`${k} threw: ${e?.message}`));
        if (res && typeof res === 'object') expect((res as any).rows).toEqual([]);
      }
    }
    expect(failures.splice(0)).toEqual([]);
  });

  it('U12: a well-formed address keyword finds its contract in any letter case', async () => {
    const [row] = (await sequelize.query(
      `SELECT convert_from(address, 'utf8') AS address FROM contract LIMIT 1`,
      { type: QueryTypes.SELECT },
    )) as unknown as { address: string }[];
    const ids: string[][] = [];
    const svc: ExploreService = Object.assign(service() as any, {
      exploreCoreService: {
        findAssetsByIds: async (x: string[]) => {
          ids.push(x);
          return x;
        },
      },
    });
    for (const k of [row.address.toLowerCase(), row.address.toUpperCase().replace('0X', '0x')]) {
      await svc.assets({ ...base, chainId: undefined, keywords: [k] });
    }
    expect(failures.splice(0)).toEqual([]);
    expect(ids.length).toBe(2);
  });

  /**
   * Review 4, U20: `%` and `_` in a keyword were LIKE wildcards: `%%%`
   * matched every asset name (a full scan for any visitor).
   */
  it('U20: % and _ in a keyword are matched literally', async () => {
    const ids: string[][] = [];
    const svc: ExploreService = Object.assign(service() as any, {
      exploreCoreService: {
        findAssetsByIds: async (x: string[]) => {
          ids.push(x);
          return x;
        },
        findAssetsSimpleByIds: async () => [],
      },
    });
    for (const k of ['%%%', '___', '%_%']) {
      await svc.assets({ ...base, chainId: undefined, keywords: [k] });
      await svc.assetsTest({ ...base, chainId: undefined, keywords: [k] });
    }
    expect(failures.splice(0)).toEqual([]);
    // no asset name of the e2e database contains these literally
    expect(ids.flat()).toEqual([]);
  });

  it('explore/assets/simple with isVerified / excludeUsername / username / walletAddress', async () => {
    for (const extra of [
      { isVerified: true },
      { isVerified: false },
      { excludeUsername: "x'y" },
      { username: 'nobody' },
      { walletAddress: '0x00000000000000000000000000000000000000aa' },
      { sortBy: ['bestListPrice'] },
      { sortBy: ['-bestOfferPrice'] },
      { chainId: undefined },
    ]) {
      await service()
        .assetsSimple({ ...base, ...extra })
        .catch((e) => failures.push(`threw: ${e?.message}`));
    }
    expect(failures.splice(0)).toEqual([]);
  });
});
