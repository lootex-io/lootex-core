import * as express from 'express';
import { Sequelize } from 'sequelize-typescript';
import { SeaportOrder, SeaportOrderAsset } from '@/model/entities';
import { connectTestDb } from '@/test-support/db';
import { ORDER_SORTS, orderSortOf } from './order-sort';

declare const describe: any, it: any, expect: any, beforeAll: any, afterAll: any;

/**
 * S1 (second review): what a hostile `sortBy` on `GET api/v3/orders` could
 * reach when the old code handed it to Sequelize `order:` unchecked
 * (Sequelize 6.37, real Postgres). The values are produced by Express's own
 * query parser from a query string, exactly as the HTTP layer did.
 *
 * Result: no SQL injection — Sequelize quotes every string as an identifier
 * and strips `"` from it, a non-direction second element becomes a further
 * quoted path segment, and objects ({val}, {fn}, {model}) are not Sequelize
 * method instances. What WAS reachable: sorting by any column of the order and
 * the included tables (an ordering oracle on e.g. `signature`), and 500s with
 * database error text for everything else. The new code accepts only a
 * `sortBy` key from ORDER_SORTS (order-sort.ts); the last case checks that
 * every allow-listed sort runs.
 */
describe('S1: Sequelize `order` with request-shaped values (record)', () => {
  let sequelize: Sequelize;

  beforeAll(async () => {
    sequelize = await connectTestDb();
  });
  afterAll(async () => {
    await sequelize.close();
  });

  /** Runs findAll with `order` = value; returns the SQL, the error, the time. */
  const probe = async (order: unknown) => {
    const sql: string[] = [];
    const started = Date.now();
    try {
      await SeaportOrder.findAll({
        attributes: ['id'],
        order: order as any,
        limit: 1,
        logging: (s: string) => sql.push(s.replace('Executing (default): ', '')),
      });
      return { sql: sql.join('\n'), error: null, ms: Date.now() - started };
    } catch (err) {
      return { sql: sql.join('\n'), error: String(err?.message ?? err), ms: Date.now() - started };
    }
  };
  // Express's qs parser ON PURPOSE (W6 handoff H4 not applied here): this file
  // records what Sequelize 6 did with the request shapes the OLD HTTP layer
  // produced (objects such as {val}/{fn}); the current parser
  // (common/validators/query-string) cannot produce them, so with it the
  // record would be empty. The specs of the current HTTP layer are
  // order-sort.spec.ts and order.query-dto.spec.ts.
  const parseQuery = express().get('query parser fn');
  const fromQuery = (query: string) => parseQuery(query).sortBy;
  const q = encodeURIComponent;

  it('a direction slot carrying SQL becomes a quoted identifier segment (error, no injection)', async () => {
    const value = fromQuery(`sortBy[0][0]=id&sortBy[0][1]=${q('ASC; SELECT pg_sleep(5)--')}`);
    expect(value).toEqual([['id', 'ASC; SELECT pg_sleep(5)--']]);
    const r = await probe(value);
    expect(r.sql).toContain('ORDER BY "SeaportOrder"."id""ASC; SELECT pg_sleep(5)--" LIMIT 1');
    expect(r.error).toMatch(/does not exist/);
    expect(r.ms).toBeLessThan(4000);
  });

  it('a column slot carrying a double quote has the quote stripped (no breakout)', async () => {
    const r = await probe(fromQuery(`sortBy[0][0]=${q('id"; SELECT pg_sleep(5)--')}&sortBy[0][1]=ASC`));
    expect(r.sql).toContain('ORDER BY "SeaportOrder"."id; SELECT pg_sleep(5)--" ASC');
    expect(r.error).toMatch(/does not exist/);
    expect(r.ms).toBeLessThan(4000);
  });

  it('a third element is quoted after the direction (syntax error, no injection)', async () => {
    const r = await probe(fromQuery(`sortBy[0][0]=id&sortBy[0][1]=ASC&sortBy[0][2]=${q('x; select 1')}`));
    expect(r.sql).toContain('ORDER BY "SeaportOrder"."id" ASC"x; select 1"');
    expect(r.error).toMatch(/syntax error/);
  });

  it('literal-shaped objects ({val}, {fn}, {model}) and nested arrays are not raw SQL', async () => {
    for (const query of [
      `sortBy[0][0][val]=${q('(SELECT pg_sleep(5))')}&sortBy[0][1]=ASC`,
      `sortBy[0][0][fn]=pg_sleep&sortBy[0][0][args][0]=5&sortBy[0][1]=ASC`,
      `sortBy[0][0][model]=Account&sortBy[0][1]=id&sortBy[0][2]=ASC`,
      `sortBy[0][0][0][model]=x&sortBy[0][1]=ASC`,
      'sortBy[0][0][0]=id&sortBy[0][1]=desc',
    ]) {
      const r = await probe(fromQuery(query));
      expect(r.sql).not.toMatch(/pg_sleep/);
      expect(r.error).toMatch(/zero-length delimited identifier/);
      expect(r.ms).toBeLessThan(4000);
    }
    const bare = await probe(fromQuery(`sortBy[0][val]=${q('(SELECT pg_sleep(5))')}`));
    expect(bare.error).toMatch(/Unknown structure passed to order/);
    expect(bare.sql).toBe('');
  });

  it('a JSON-path-looking or long column name is one quoted identifier', async () => {
    const json = await probe(fromQuery(`sortBy[0][0]=${q('id->>(select 1)')}&sortBy[0][1]=ASC`));
    expect(json.sql).toContain('"SeaportOrder"."id->>(select 1)" ASC');
    expect(json.error).toMatch(/does not exist/);
    const long = await probe([['x'.repeat(10_000), 'ASC']]);
    expect(long.error).not.toBeNull();
  });

  it('WAS reachable: sorting by any column (ordering oracle), e.g. the signature', async () => {
    const r = await probe(fromQuery('sortBy[0][0]=signature&sortBy[0][1]=DESC'));
    expect(r.error).toBeNull();
    expect(r.sql).toContain('ORDER BY "SeaportOrder"."signature" DESC');
    // deeper nesting collapses to a valid column too
    const nested = await probe(fromQuery('sortBy[0][0][0][0]=id&sortBy[0][0][0][1]=DESC'));
    expect(nested.error).toBeNull();
  });

  it('every allow-listed sort runs against the real schema', async () => {
    for (const key of Object.keys(ORDER_SORTS)) {
      const r = await probe(orderSortOf(key as keyof typeof ORDER_SORTS));
      expect({ key, error: r.error }).toEqual({ key, error: null });
    }
  });

  it('decision 6: every sort of an offer list (net to seller) runs, also with the include + limit of GET orders', async () => {
    for (const key of Object.keys(ORDER_SORTS)) {
      const order = orderSortOf(key as keyof typeof ORDER_SORTS, 'offer');
      const r = await probe(order);
      expect({ key, error: r.error }).toEqual({ key, error: null });
      // GET orders: included assets + limit make Sequelize sort inside and outside a sub-query
      let error: string | null = null;
      try {
        await SeaportOrder.findAll({
          where: { category: 'offer' },
          include: [{ model: SeaportOrderAsset }],
          order: order as any,
          limit: 2,
        });
      } catch (err) {
        error = String(err?.message ?? err);
      }
      expect({ key, error }).toEqual({ key, error: null });
    }
  });
});
