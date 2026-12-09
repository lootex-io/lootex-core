import { randomUUID } from 'crypto';
import { QueryTypes } from 'sequelize';
import { Sequelize } from 'sequelize-typescript';
import { EventPollerDao } from './event-poller.dao';

declare const describe: any, it: any, expect: any, beforeAll: any, afterAll: any;

/**
 * U19 (review 4): EventPollerDao.rangeTargets, the SQL of table
 * poller_range_target (migration 202612080050_poller_range_target.sql).
 *
 * Until that migration is applied to the database under test, the table is
 * created as a TEMPORARY table of this test's one connection (pg_temp is
 * searched first), from the same definition; the test says so in its output.
 */
const DDL = `CREATE TEMPORARY TABLE poller_range_target
(
  poller     varchar(32) NOT NULL,
  scope      text        NOT NULL,
  block      bigint      NOT NULL,
  target_key text        NOT NULL,
  target     jsonb       NOT NULL,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  PRIMARY KEY (poller, scope, block, target_key)
)`;

describe('U19: poller_range_target (Postgres)', () => {
  let sequelize: Sequelize;
  let dao: EventPollerDao;
  const scope = `w7-test-${randomUUID()}`;

  beforeAll(async () => {
    sequelize = new Sequelize({
      dialect: 'postgres',
      host: process.env.TEST_POSTGRES_HOST ?? '127.0.0.1',
      port: Number(process.env.TEST_POSTGRES_PORT ?? 15432),
      username: process.env.TEST_POSTGRES_USERNAME ?? 'lootex',
      password: process.env.TEST_POSTGRES_PASSWORD ?? 'lootexpassword',
      database: process.env.TEST_POSTGRES_DATABASE ?? 'dex-mainnet',
      logging: false,
      dialectOptions: { options: '-c standard_conforming_strings=on' },
      // one connection: a temporary table is visible to it only
      pool: { max: 1, min: 1 },
    });
    const [{ exists }] = (await sequelize.query(
      `SELECT to_regclass('public.poller_range_target') IS NOT NULL AS exists`,
      { type: QueryTypes.SELECT },
    )) as { exists: boolean }[];
    if (!exists) {
      process.emitWarning(
        'poller_range_target: migration 202612080050 not applied here; testing on a temporary table',
      );
      await sequelize.query(DDL);
    }
    dao = new EventPollerDao(null, sequelize);
  });

  afterAll(async () => {
    await sequelize.query(`DELETE FROM poller_range_target WHERE scope = :scope`, { replacements: { scope } });
    await sequelize.close();
  });

  it('stores once per (block, key), reads a block range, forgets a block range', async () => {
    const store = dao.rangeTargets<{ to: string }>('nft-transfer', scope);
    await store.store([
      { block: 105, key: 'c:1::a', target: { to: 'a' } },
      { block: 107, key: 'c:8:s:a', target: { to: 'a' } },
    ]);
    // the same target again (a read repeated) and a new one
    await store.store([
      { block: 107, key: 'c:8:s:a', target: { to: 'changed?' } },
      { block: 107, key: 'c:8:s:b', target: { to: 'b' } },
    ]);
    expect(await store.inRange(106, 110)).toEqual([
      { block: 107, key: 'c:8:s:a', target: { to: 'a' } },
      { block: 107, key: 'c:8:s:b', target: { to: 'b' } },
    ]);
    // another scope sees nothing
    expect(await dao.rangeTargets('nft-transfer', `${scope}-other`).inRange(0, 1000)).toEqual([]);

    await store.forgetRange(100, 106);
    expect((await store.inRange(0, 1000)).map((t) => t.key)).toEqual(['c:8:s:a', 'c:8:s:b']);
    await store.forgetRange(107, 107);
    expect(await store.inRange(0, 1000)).toEqual([]);
  });
});
