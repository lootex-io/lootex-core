import { randomBytes } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import { Sequelize } from 'sequelize-typescript';
import { EventPollerDao } from './event-poller.dao';

/**
 * T12: poller_range_read (db/migrations/202612080030_poller_range_read.sql)
 * through EventPollerDao.rangeReads, against the e2e database. The table is
 * created from the migration's own DDL as a TEMP table of this test's one
 * connection (so the test also runs before the migration was applied, and
 * leaves nothing behind); a migrated table is shadowed by it.
 */
describe('EventPollerDao.rangeReads (poller_range_read)', () => {
  let sequelize: Sequelize;
  let dao: EventPollerDao;
  const scope = `test-${randomBytes(6).toString('hex')}`;

  beforeAll(async () => {
    sequelize = new Sequelize({
      dialect: 'postgres',
      host: process.env.TEST_POSTGRES_HOST ?? '127.0.0.1',
      port: Number(process.env.TEST_POSTGRES_PORT ?? 15432),
      username: process.env.TEST_POSTGRES_USERNAME ?? 'lootex',
      password: process.env.TEST_POSTGRES_PASSWORD ?? 'lootexpassword',
      database: process.env.TEST_POSTGRES_DATABASE ?? 'dex-mainnet',
      logging: false,
      pool: { max: 1, min: 1 }, // one session: the TEMP table is visible to every query
    });
    const migration = readFileSync(
      join(__dirname, '../../../../../db/migrations/202612080030_poller_range_read.sql'),
      'utf8',
    );
    const ddl = migration
      .slice(migration.indexOf('CREATE TABLE'), migration.indexOf(');') + 2)
      .replace('CREATE TABLE IF NOT EXISTS', 'CREATE TEMP TABLE');
    await sequelize.query(ddl);
    dao = new EventPollerDao(null as any, sequelize);
  });

  afterAll(async () => {
    await sequelize.query(`DELETE FROM poller_range_read WHERE scope = :scope`, {
      replacements: { scope },
    });
    await sequelize.close();
  });

  const read = (fromBlock: number, toBlock: number, digest = 'a') => ({
    fromBlock,
    toBlock,
    digest: digest.repeat(64),
    logCount: 0,
  });

  it('records, lists up to the read checkpoint oldest first, finalizes and forgets', async () => {
    const store = dao.rangeReads('seaport', scope);
    await store.record(read(101, 110));
    await store.record(read(111, 120));
    await store.record(read(121, 130)); // past the read checkpoint below: not pending
    expect((await store.pending(120, 10)).map((r) => [r.fromBlock, r.toBlock])).toEqual([
      [101, 110],
      [111, 120],
    ]);
    expect((await store.pending(120, 1)).map((r) => r.fromBlock)).toEqual([101]);

    await store.finalize(101);
    expect((await store.pending(130, 10)).map((r) => r.fromBlock)).toEqual([111, 121]);

    await store.forgetFrom(111);
    expect(await store.pending(1000, 10)).toEqual([]);
  });

  it('a read of the same start replaces the old record and drops records it overlaps', async () => {
    const store = dao.rangeReads('nft-transfer', scope);
    await store.record(read(201, 210, 'a'));
    await store.record(read(211, 220, 'a'));
    // the read checkpoint went back to 200 and the range was read as 201-215
    await store.record(read(201, 215, 'b'));
    const pending = await store.pending(1000, 10);
    expect(pending).toEqual([{ fromBlock: 201, toBlock: 215, digest: 'b'.repeat(64), logCount: 0 }]);
    // pollers and scopes are separate
    expect(await dao.rangeReads('seaport', `${scope}-other`).pending(1000, 10)).toEqual([]);
    await store.forgetFrom(0);
  });
});
