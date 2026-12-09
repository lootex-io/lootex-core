/**
 * Review 6, X8: a row a migration quarantined (a counter `abc`, an address
 * that is not UTF-8) must not make a statement fail. Proved against
 * Postgres, not by argument:
 *
 *  - the FORMER statements (kept verbatim below) raise on such a row: the
 *    API start-up fee-recipient check (currency address not UTF-8; no
 *    predicate could have saved it) and CounterIncremented's cancel (an open
 *    quarantined order with counter `abc`: the whole event failed and the
 *    maker's other, valid orders stayed open);
 *  - whether a closed quarantined row is reached by the cast depends on the
 *    plan (recorded by the "closed row" test); Postgres does not promise an
 *    order of WHERE conditions, only of CASE (core/dao/castable.ts);
 *  - every core/dao/castable.ts helper gives NULL / false for such a value
 *    and never raises; the statements now built from them do not raise.
 *
 * Decision 58 (review 6, orchestrator default, NOT yet confirmed by the
 * product owner): a stored creator fee recipient the deny-list refuses is
 * switched off and reported.
 */
import { randomBytes } from 'crypto';
import { QueryTypes } from 'sequelize';
import { Sequelize } from 'sequelize-typescript';
import { ActiveChainConfig } from '@/common/utils/chain.config';
import {
  Asset,
  AssetAsEthAccount,
  AssetExtra,
  Blockchain,
  Collection,
  SeaportOrder,
  SeaportOrderAsset,
  SeaportOrderHistory,
} from '@/model/entities';
import { AssetExtraDao } from '@/core/dao/asset-extra-dao';
import { SeaportOrderHistoryDao } from '@/core/dao/seaport-order-history-dao';
import { OrderStateService } from '@/core/order-state/order-state.service';
import {
  CREATOR_FEE_RECIPIENT_REPORT,
  ServiceFeeRecipientBootCheck,
  currencyContractAddresses,
  disableRefusedCreatorFeeRecipients,
} from '@/configuration/marketplace-contracts';
import { connectTestDb, deleteOrders, findUnusedAsset, insertListing } from '@/test-support/db';
import {
  addressInSql,
  addressIsSql,
  addressOfSql,
  byteaTextSql,
  decimalOfTextSql,
  uintOfByteaSql,
  uintOfTextSql,
} from './castable';
import { CollectionDao } from './collection-dao';
import { collectionFloorSql, collectionsFloorSql, floorReplacements } from './floor-price';

declare const describe: any, it: any, expect: any, beforeAll: any, afterAll: any, afterEach: any;

/** bytes that are not UTF-8 (convert_from raises on them) */
const NOT_UTF8 = `'\\xff00fe'::bytea`;
const hexAddress = () => `0x${randomBytes(20).toString('hex')}`;

describe('X8: castable accessors against Postgres', () => {
  let sequelize: Sequelize;
  let service: OrderStateService;
  let asset: Awaited<ReturnType<typeof findUnusedAsset>>;
  const orders: string[] = [];
  const currencies: string[] = [];
  const collections: string[] = [];

  const one = async <T>(sql: string, replacements: Record<string, unknown> = {}): Promise<T> =>
    ((await sequelize.query(sql, { replacements, type: QueryTypes.SELECT })) as unknown as T[])[0];

  /** runs `sql` as a migration session would (the only one allowed to set legacy_quarantined) */
  const asMigration = (sql: string, replacements: Record<string, unknown> = {}) =>
    sequelize.transaction(async (transaction) => {
      await sequelize.query(`SET LOCAL lootex.migration = 'on'`, { transaction });
      await sequelize.query(sql, { replacements, transaction });
    });

  const status = async (id: string) =>
    (await one<{ status: string }>(`SELECT status FROM seaport_order WHERE id = :id`, { id })).status;

  const errorOf = async (promise: Promise<unknown>) => {
    try {
      await promise;
      return null;
    } catch (error) {
      return `${(error as Error).message}`;
    }
  };

  beforeAll(async () => {
    sequelize = await connectTestDb();
    service = new OrderStateService(
      SeaportOrder,
      SeaportOrderAsset,
      SeaportOrderHistory,
      sequelize,
      null,
      new AssetExtraDao(
        Asset,
        AssetAsEthAccount,
        AssetExtra,
        Blockchain,
        Collection,
        SeaportOrder,
        SeaportOrderAsset,
        sequelize,
      ),
      new SeaportOrderHistoryDao(SeaportOrderHistory),
      { delCache: async () => true, setIfAbsent: async () => true } as any,
    );
    asset = await findUnusedAsset(sequelize);
  });

  afterEach(async () => {
    await deleteOrders(sequelize, orders.splice(0));
    if (currencies.length > 0) {
      await sequelize.query(`DELETE FROM currency WHERE id IN (:ids)`, {
        replacements: { ids: currencies.splice(0) },
      });
    }
    if (collections.length > 0) {
      const ids = collections.splice(0);
      await sequelize.query(
        `DELETE FROM migration_quarantine WHERE migration = :m AND row_id IN (:ids)`,
        { replacements: { m: CREATOR_FEE_RECIPIENT_REPORT, ids } },
      );
      await sequelize.query(`DELETE FROM collections WHERE id IN (:ids)`, { replacements: { ids } });
    }
  });

  afterAll(() => sequelize.close());

  /** a currency row of the configured chain whose address is not UTF-8, quarantined as 0043 does */
  const junkCurrency = async () => {
    const [{ id }] = (await sequelize.query(
      `SELECT id FROM blockchain WHERE chain_id = :chainId LIMIT 1`,
      { replacements: { chainId: ActiveChainConfig.id }, type: QueryTypes.SELECT },
    )) as { id: string }[];
    const symbol = `X8${randomBytes(2).toString('hex')}`;
    await asMigration(
      `INSERT INTO currency (address, name, symbol, decimals, is_native, is_wrapped, blockchain_id, legacy_quarantined)
       VALUES (${NOT_UTF8} || convert_to(:suffix, 'utf8'), 'X8 junk', :symbol, 18, false, true, :blockchainId, true)`,
      { suffix: symbol, symbol, blockchainId: id },
    );
    const inserted = await one<{ id: string }>(`SELECT id::text AS id FROM currency WHERE symbol = :symbol`, {
      symbol,
    });
    currencies.push(inserted.id);
    return inserted.id;
  };

  describe('the helpers never raise', () => {
    // The value is a COLUMN of a two-row VALUES (a ValuesScan), as in a real
    // table. With a literal (`CASE WHEN 'abc' ~ .. THEN 'abc'::numeric END`)
    // the planner folds the constant THEN branch and raises: the documented
    // exception to the CASE order, which never applies to a column.
    const onColumn = (expression: (column: string) => string, input: string) =>
      `SELECT ${expression('t.v')} AS v FROM (VALUES (1, ${input}), (2, NULL)) t(k, v) WHERE t.k = 1`;
    const ADDR = `'0x00000000000000000000000000000000000000aa'`;
    it.each([
      ['byteaTextSql', onColumn((c) => `${byteaTextSql(c)} IS NOT NULL`, NOT_UTF8), true],
      ['addressOfSql (not UTF-8)', onColumn(addressOfSql, NOT_UTF8), null],
      ['addressOfSql (an address in capitals)', onColumn(addressOfSql, `convert_to('0x00000000000000000000000000000000000000AA', 'utf8')`), '0x00000000000000000000000000000000000000aa'],
      ['addressIsSql (not UTF-8)', onColumn((c) => addressIsSql(c, ADDR), NOT_UTF8), false],
      ['addressIsSql (the address)', onColumn((c) => addressIsSql(c, `'0x00000000000000000000000000000000000000AA'`), `convert_to(${ADDR}, 'utf8')`), true],
      ['addressInSql', onColumn((c) => addressInSql(c, ADDR), NOT_UTF8), false],
      ['uintOfTextSql (abc)', onColumn(uintOfTextSql, `'abc'`), null],
      ['uintOfTextSql (1.5)', onColumn(uintOfTextSql, `'1.5'`), null],
      ['uintOfTextSql (-0)', onColumn(uintOfTextSql, `'-0'`), null],
      ['uintOfTextSql (79 digits)', onColumn(uintOfTextSql, `'${'9'.repeat(79)}'`), null],
      ['uintOfTextSql (42)', onColumn((c) => `${uintOfTextSql(c)}::text`, `'42'`), '42'],
      ['uintOfByteaSql (not UTF-8)', onColumn(uintOfByteaSql, NOT_UTF8), null],
      ['uintOfByteaSql (7)', onColumn((c) => `${uintOfByteaSql(c)}::text`, `convert_to('7', 'utf8')`), '7'],
      ['decimalOfTextSql (abc)', onColumn((c) => decimalOfTextSql(c), `'abc'`), null],
      ['decimalOfTextSql (1e5)', onColumn((c) => decimalOfTextSql(c), `'1e5'`), null],
      ['decimalOfTextSql (62 integer digits into numeric(78,17))', onColumn((c) => decimalOfTextSql(c), `'${'9'.repeat(62)}'`), null],
      ['decimalOfTextSql (300 digits into numeric)', onColumn((c) => decimalOfTextSql(c, 'NUMERIC'), `'${'9'.repeat(300)}'`), null],
      ['decimalOfTextSql (-1.25)', onColumn((c) => `${decimalOfTextSql(c)}::text`, `'-1.25'`), '-1.25000000000000000'],
    ])('%s', async (_label, sql, expected) => {
      expect((await one<{ v: unknown }>(sql as string)).v).toEqual(expected);
    });

    it('a literal is folded by the planner (why the tests above use a column)', async () => {
      expect(await errorOf(sequelize.query(`SELECT ${uintOfTextSql(`'abc'`)} AS v`))).toMatch(
        /invalid input syntax for type numeric/,
      );
    });

    it('the CASE guard holds where a WHERE condition would not: casting a column of junk rows', async () => {
      const rows = await sequelize.query(
        `SELECT ${uintOfTextSql('v')} AS n FROM (VALUES ('1'), ('abc'), ('-0'), ('2')) t(v) WHERE ${uintOfTextSql('v')} < 2`,
        { type: QueryTypes.SELECT },
      );
      expect(rows).toEqual([{ n: '1' }]);
    });
  });

  describe('API start: a quarantined currency row that is not UTF-8', () => {
    it('the former statement raises on it (the start-up check crashed the API)', async () => {
      await junkCurrency();
      const former = `SELECT lower(convert_from(c.address, 'utf8')) AS address
         FROM currency c
         JOIN blockchain b ON b.id = c.blockchain_id
        WHERE b.chain_id = :chainId
          AND c.deleted_at IS NULL`;
      expect(
        await errorOf(sequelize.query(former, { replacements: { chainId: ActiveChainConfig.id } })),
      ).toMatch(/invalid byte sequence/);
    });

    it('currencyContractAddresses skips it; the service-fee boot check and the floor do not raise', async () => {
      await junkCurrency();
      const listed = await currencyContractAddresses(sequelize);
      expect(listed.every((address) => /^0x[0-9a-f]{40}$/.test(address))).toBe(true);
      const saved = process.env.SERVICE_FEE_ADDRESS;
      process.env.SERVICE_FEE_ADDRESS = hexAddress();
      try {
        expect(await errorOf(new ServiceFeeRecipientBootCheck(sequelize).onApplicationBootstrap())).toBeNull();
      } finally {
        if (saved === undefined) delete process.env.SERVICE_FEE_ADDRESS;
        else process.env.SERVICE_FEE_ADDRESS = saved;
      }
      const listing = await insertListing(asset);
      orders.push(listing.id);
      expect(
        await errorOf(
          sequelize.query(collectionFloorSql(), {
            replacements: {
              ...floorReplacements(),
              chainId: asset.chainId,
              contractAddress: asset.contractAddress.toLowerCase(),
            },
            type: QueryTypes.SELECT,
          }),
        ),
      ).toBeNull();
      expect(
        await errorOf(
          sequelize.query(collectionsFloorSql(), { replacements: floorReplacements(), type: QueryTypes.SELECT }),
        ),
      ).toBeNull();
    });
  });

  describe('collection statistics: an order item whose token is not UTF-8', () => {
    it('the counts, floor and best offer of the collection do not raise', async () => {
      const listing = await insertListing(asset);
      orders.push(listing.id);
      const junk = await insertListing(asset);
      orders.push(junk.id);
      await asMigration(
        `UPDATE seaport_order_asset SET token = ${NOT_UTF8}, legacy_quarantined = true WHERE seaport_order_id = :id;
         UPDATE seaport_order SET legacy_quarantined = true, shape_failing = true WHERE id = :id`,
        { id: junk.id },
      );
      const dao = Object.assign(Object.create(CollectionDao.prototype), {
        sequelizeInstance: sequelize,
      }) as CollectionDao;
      const counts = await dao.offerableOrderCounts(asset.contractAddress, asset.chainId);
      expect(counts.listings).toBeGreaterThanOrEqual(1);
      expect(await errorOf(dao.floorPerPrice(asset.contractAddress, `${asset.chainId}`))).toBeNull();
      expect(await errorOf(dao.bestOfferPerPrice(asset.contractAddress, `${asset.chainId}`))).toBeNull();
    });
  });

  describe("CounterIncremented: a quarantined order whose counter is 'abc'", () => {
    /** a listing of `offerer` on `seaport` with counter 0; `junk`: counter 'abc', quarantined */
    const order = async (offerer: string, seaport: string, junk?: { status: string }) => {
      const row = await insertListing(asset);
      orders.push(row.id);
      await sequelize.query(
        `UPDATE seaport_order SET offerer = convert_to(:offerer, 'utf8'), exchange_address = convert_to(:seaport, 'utf8') WHERE id = :id`,
        { replacements: { id: row.id, offerer, seaport } },
      );
      if (junk) {
        await asMigration(
          `UPDATE seaport_order SET counter = 'abc', legacy_quarantined = true, shape_failing = true,
                  status = :status, is_fillable = (:status = 'active'), is_cancelled = (:status = 'cancelled'),
                  is_expired = (:status = 'expired')
            WHERE id = :id`,
          { id: row.id, status: junk.status },
        );
      }
      return row.id;
    };

    const FORMER_CANCEL_SQL = `SELECT id FROM seaport_order
        WHERE offerer = convert_to(:offerer, 'utf8') AND chain_id = :chainId
          AND lower(convert_from(exchange_address, 'utf8')) = :exchangeAddress
          AND CAST(trim(counter) AS numeric) < CAST(:newCounter AS numeric)
          AND status IN ('active', 'unfunded')`;
    const replacementsOf = (offerer: string, seaport: string) => ({
      offerer,
      chainId: asset.chainId,
      exchangeAddress: seaport,
      newCounter: '1',
    });

    it('OPEN (before the start sweep invalidates it): the former statement raises', async () => {
      const offerer = hexAddress();
      const seaport = hexAddress();
      await order(offerer, seaport, { status: 'active' });
      expect(
        await errorOf(sequelize.query(FORMER_CANCEL_SQL, { replacements: replacementsOf(offerer, seaport) })),
      ).toMatch(/invalid input syntax for type numeric/);
    });

    it('CLOSED: the plan Postgres chose here tests the status first (recorded; not promised by Postgres)', async () => {
      const offerer = hexAddress();
      const seaport = hexAddress();
      await order(offerer, seaport, { status: 'invalidated' });
      const error = await errorOf(
        sequelize.query(FORMER_CANCEL_SQL, { replacements: replacementsOf(offerer, seaport) }),
      );
      // eslint-disable-next-line no-console
      console.log(`X8 closed quarantined row, former cancel statement: ${error ?? 'no error'}`);
      expect(error === null || /invalid input syntax/.test(error)).toBe(true);
    });

    it("cancelAllOf cancels the maker's valid orders and leaves the junk row to the start sweep (no error)", async () => {
      const offerer = hexAddress();
      const seaport = hexAddress();
      const valid = await order(offerer, seaport);
      const junk = await order(offerer, seaport, { status: 'active' });
      expect(
        await errorOf(service.cancelAllOf(offerer, asset.chainId, { newCounter: '1', exchangeAddress: seaport })),
      ).toBeNull();
      expect(await status(valid)).toBe('cancelled');
      expect(await status(junk)).toBe('active');
    });
  });

  describe('decision 58: a stored creator fee recipient the deny-list refuses', () => {
    const collection = async (recipient: string, isCreatorFee = true) => {
      const contract = hexAddress();
      const slug = `x8-${randomBytes(4).toString('hex')}`;
      const [row] = (await sequelize.query(
        `INSERT INTO collections (id, chain_id, chain_short_name, contract_address, slug, name, is_creator_fee, creator_fee, creator_fee_address)
         VALUES (gen_random_uuid(), :chainId, 'x8', :contract, :slug, 'X8', :isCreatorFee, 2.5, :recipient)
         RETURNING id`,
        {
          replacements: { chainId: ActiveChainConfig.id, contract, slug, isCreatorFee, recipient: recipient === 'own' ? contract : recipient },
          type: QueryTypes.SELECT,
        },
      )) as { id: string }[];
      collections.push(row.id);
      return { id: row.id, slug, contract };
    };
    const enabled = async (id: string) =>
      (await one<{ on: boolean }>(`SELECT is_creator_fee AS on FROM collections WHERE id = :id`, { id })).on;

    it('is switched off and reported once (slug, recipient, reason); a usable one and a switched-off one are left alone', async () => {
      const currency = (await currencyContractAddresses(sequelize))[0];
      expect(currency).toBeDefined();
      const toCurrency = await collection(currency);
      const toOwn = await collection('own');
      const seaport = hexAddress();
      const toSeaport = await collection(seaport);
      const fine = await collection(hexAddress());
      const alreadyOff = await collection(currency, false);

      const disabled = await disableRefusedCreatorFeeRecipients(sequelize, ActiveChainConfig.id, [seaport]);
      const mine = disabled.filter((d) => collections.includes(d.id));
      expect(mine.map((d) => [d.slug, d.reason]).sort()).toEqual(
        [
          [toCurrency.slug, 'a currency contract of the chain'],
          [toOwn.slug, "the collection's own contract"],
          [toSeaport.slug, 'the exchange (Seaport) contract'],
        ].sort(),
      );
      expect(await enabled(toCurrency.id)).toBe(false);
      expect(await enabled(toOwn.id)).toBe(false);
      expect(await enabled(toSeaport.id)).toBe(false);
      expect(await enabled(fine.id)).toBe(true);
      expect(await enabled(alreadyOff.id)).toBe(false);

      const report = (await sequelize.query(
        `SELECT row_id, old_value, action, reason FROM migration_quarantine WHERE migration = :m AND row_id = :id`,
        { replacements: { m: CREATOR_FEE_RECIPIENT_REPORT, id: toCurrency.id }, type: QueryTypes.SELECT },
      )) as { row_id: string; old_value: string; action: string; reason: string }[];
      expect(report).toHaveLength(1);
      expect(report[0]).toMatchObject({ action: 'disabled', old_value: currency });
      expect(report[0].reason).toContain(toCurrency.slug);

      // idempotent: a second start reports nothing new
      const again = await disableRefusedCreatorFeeRecipients(sequelize, ActiveChainConfig.id, [seaport]);
      expect(again.filter((d) => collections.includes(d.id))).toEqual([]);
    });
  });
});
