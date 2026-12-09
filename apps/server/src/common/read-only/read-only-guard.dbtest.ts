/**
 * Runtime read-only guard against real Postgres (third review T3): the
 * Sequelize hook refuses a write of a @ReadOnly GET's policy before the
 * statement reaches the database (no row appears), lets reads through, and
 * lets a @Refreshes policy write its declared table only.
 * Run: e2e/run.sh db-test -- read-only-guard
 */
import { randomUUID } from 'crypto';
import { QueryTypes } from 'sequelize';
import { Sequelize } from 'sequelize-typescript';
import { Collection } from '@/model/entities';
import { connectTestDb } from '@/test-support/db';
import { installSequelizeReadOnlyGuard } from './install';
import { policyFor, recordedViolations, runUnderPolicy } from './read-only-context';

describe('read-only guard on Postgres (T3)', () => {
  let sequelize: Sequelize;
  const readOnly = policyFor({ kind: 'read-only' }, 'Test.readOnly');
  const refreshesCollections = policyFor(
    { kind: 'refreshes', what: 'test', writes: { tables: ['collections'], maxRows: 1 } },
    'Test.refresh',
  );

  beforeAll(async () => {
    sequelize = installSequelizeReadOnlyGuard(await connectTestDb());
  });
  afterAll(async () => {
    await sequelize?.close();
  });
  beforeEach(() => {
    recordedViolations.length = 0;
  });

  const countSlug = async (slug: string) =>
    Number(
      (
        (await sequelize.query(
          'SELECT count(*)::int AS n FROM collections WHERE slug = :slug',
          { replacements: { slug }, type: QueryTypes.SELECT },
        )) as { n: number }[]
      )[0].n,
    );

  it('reads pass under a @ReadOnly policy', async () => {
    const rows = await runUnderPolicy(readOnly, () =>
      Collection.findAll({ limit: 2 }),
      'throw',
    );
    expect(Array.isArray(rows)).toBe(true);
    expect(recordedViolations).toEqual([]);
  });

  it('findOrCreate of a missing collection is refused and creates nothing', async () => {
    const slug = `ro-guard-${randomUUID()}`;
    await expect(
      runUnderPolicy(
        readOnly,
        () =>
          Collection.findOrCreate({
            where: { slug },
            defaults: { slug, chainId: 1, contractAddress: '0x' },
          }),
        'throw',
      ),
    ).rejects.toThrow(/READ_ONLY_GUARD throw: read-only handler Test.readOnly wrote table collections/);
    expect(await countSlug(slug)).toBe(0);
  });

  it('a raw UPDATE is refused before it runs', async () => {
    await expect(
      runUnderPolicy(
        readOnly,
        () =>
          sequelize.query(
            `UPDATE collections SET name = name WHERE slug = 'ro-guard-none'`,
          ),
        'throw',
      ),
    ).rejects.toThrow(/wrote table collections \(UPDATE\)/);
  });

  it('a @Refreshes policy writes its declared table, nothing else', async () => {
    const t = await sequelize.transaction();
    try {
      await runUnderPolicy(
        refreshesCollections,
        async () => {
          await sequelize.query(
            `UPDATE collections SET name = name WHERE slug = 'ro-guard-none'`,
            { transaction: t },
          );
          await expect(
            sequelize.query(
              `UPDATE asset_extra SET asset_id = asset_id WHERE false`,
              { transaction: t },
            ),
          ).rejects.toThrow(/wrote table asset_extra/);
        },
        'throw',
      );
    } finally {
      await t.rollback();
    }
  });

  it('log mode lets the write run and records it', async () => {
    await runUnderPolicy(
      readOnly,
      () =>
        sequelize.query(
          `UPDATE collections SET name = name WHERE slug = 'ro-guard-none'`,
        ),
      'log',
    );
    expect(recordedViolations.join('\n')).toMatch(/READ_ONLY_GUARD log/);
  });
});
