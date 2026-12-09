import { randomBytes } from 'crypto';
import { Op, QueryTypes } from 'sequelize';
import { Sequelize } from 'sequelize-typescript';
import { Collection } from '@/model/entities';
import { connectTestDb } from '@/test-support/db';
import { collectionKeywordSearch } from './collection-keyword-search';

declare const describe: any, it: any, expect: any, beforeAll: any, afterAll: any;

/**
 * Review 3, T1: the collection keyword search against a real PostgreSQL.
 *
 * KEYWORD_SEARCH_IMPL=legacy runs the removed implementation (the
 * `escape-sql-string` quoting pasted into a `CASE WHEN … ILIKE … END` literal,
 * reproduced below without the package) — that is how the RED run was made.
 */
const legacyQuote = (value: string) => `'${value.replace(/'/g, "''")}'`; // escape-sql-string 1.2.2 default
const legacy = (keywords: string[]) => {
  const words = keywords.filter((e) => e != null && e.length > 0);
  const clauses = words.map((k) => `"Collection"."name" ILIKE ${legacyQuote(`%${k}%`)}`);
  return {
    where: undefined,
    order: [Sequelize.literal(`CASE WHEN ${clauses.join(' OR ')} THEN 1 ELSE 2 END`), 'ASC'],
  };
};
const impl = (keywords: string[]) =>
  process.env.KEYWORD_SEARCH_IMPL === 'legacy'
    ? legacy(keywords)
    : collectionKeywordSearch(keywords);

/** what an attacker types into the search box */
export const HOSTILE_KEYWORDS: [string, string][] = [
  ['quote', "a'b"],
  ['backslash-quote', "a\\'b"],
  ['two quotes', "a''b"],
  ['dollar quote', 'a$$b'],
  ['dollar param', '$1'],
  ['comment', 'a--b'],
  ['block comment open', 'a/*b'],
  ['block comment close', 'a*/b'],
  ['semicolon', 'a;b'],
  ['percent', '100%'],
  ['underscore', 'a_b'],
  ['backslash', 'a\\b'],
  ['left single quote', 'a‘b'],
  ['right single quote', 'a’b'],
  ['left double quote', 'a“b'],
  ['right double quote', 'a”b'],
  ['fullwidth apostrophe', 'a＇b'],
  ['NUL', 'a\u0000b'],
  ['long', 'x'.repeat(10_000)],
  ['breakout attempt', "x%') THEN 1 ELSE 2 END, (SELECT 1/0) --"],
  ['backslash breakout', "x\\') THEN 1 ELSE 2 END, (SELECT 1/0) --"],
];

describe('collection keyword search is injection-proof on PostgreSQL (T1)', () => {
  let sequelize: Sequelize;
  const tag = `kw${randomBytes(4).toString('hex')}`;
  const ids: string[] = [];

  beforeAll(async () => {
    sequelize = await connectTestDb();
    // one collection per hostile name (PostgreSQL text can not hold a NUL)
    for (const [label, keyword] of HOSTILE_KEYWORDS) {
      if (keyword.includes('\u0000') || keyword.length > 200) continue;
      const address = `0x${randomBytes(20).toString('hex')}`;
      const row = await Collection.create({
        contractAddress: address,
        chainId: 1868,
        chainShortName: 'soneium',
        name: `${tag} ${keyword}`,
        slug: `${tag}-${label.replace(/\W/g, '-')}`,
      } as any);
      ids.push(row.id);
    }
  });

  afterAll(async () => {
    if (ids.length) await Collection.destroy({ where: { id: ids }, force: true });
    await sequelize?.close();
  });

  it('precondition: the connection quotes strings the standard way', async () => {
    const [row] = (await sequelize.query('SHOW standard_conforming_strings', {
      type: QueryTypes.SELECT,
    })) as { standard_conforming_strings: string }[];
    expect(row.standard_conforming_strings).toBe('on');
  });

  it('empty keyword lists neither filter nor break the query', async () => {
    for (const keywords of [[], [''], ['', '']]) {
      const search = impl(keywords);
      await expect(
        Collection.findAll({
          where: search?.where ?? {},
          order: search ? [search.order as any, ['createdAt', 'DESC']] : [['createdAt', 'DESC']],
          limit: 1,
        }),
      ).resolves.toBeDefined();
    }
  });

  for (const [label, keyword] of HOSTILE_KEYWORDS) {
    it(`"${label}" is searched for literally, never run`, async () => {
      const search = impl([keyword]);
      const rows = await Collection.findAll({
        where: { [Op.and]: [{ name: { [Op.like]: `${tag}%` } }, search?.where ?? {}] },
        order: [search!.order as any, ['createdAt', 'DESC']],
        limit: 50,
      });
      if (keyword.includes('\u0000') || keyword.length > 200) {
        // nothing has that name: the query ran and found nothing extra
        expect(Array.isArray(rows)).toBe(true);
        return;
      }
      // the collection named after the keyword is found and ranked first
      expect(rows.map((r) => r.name)).toContain(`${tag} ${keyword}`);
      expect(rows[0].name.includes(keyword)).toBe(true);
    });
  }

  it('% and _ in a keyword match literally', async () => {
    for (const [keyword, name] of [['%', '100%'], ['_', 'a_b']]) {
      const search = collectionKeywordSearch([keyword]);
      const rows = await Collection.findAll({
        where: { name: { [Op.like]: `${tag}%` } },
        // created last, so a wildcard match would put it first
        order: [search!.order, ['createdAt', 'ASC']],
        limit: 50,
      });
      // exactly the names that contain the character come first
      const contains = rows.map((r) => r.name.slice(tag.length).includes(keyword));
      expect(contains).toEqual([...contains].sort((a, b) => Number(b) - Number(a)));
      expect(contains.filter(Boolean).length).toBeLessThan(rows.length);
      expect(rows.map((r) => r.name)).toContain(`${tag} ${name}`);
    }
  });
});
