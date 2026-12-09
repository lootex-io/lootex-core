/**
 * Review 3, SQL class: the query-field decorators turn hostile input into a
 * validation error (400) or a value of the field's shape — never something
 * that makes PostgreSQL fail later (`invalid input syntax for type integer`,
 * `OFFSET must not be negative`, a NUL) or a TypeError in a transform.
 */
import { ValidationPipe } from '@nestjs/common';
import {
  QUERY_PAGE_MAX,
  QueryAddress,
  QueryChainId,
  QueryPage,
  QueryText,
  QueryTextList,
  QueryUintString,
  QueryUuid,
} from './query-fields';
import { keywordsBaseQueryDTO } from '@/api/v3/explore/explore.dto';

class Probe {
  @QueryPage()
  page: number;

  @QueryChainId()
  chainId?: string;

  @QueryText()
  text?: string;

  @QueryTextList({ commaSeparated: true, maxItems: 10 })
  list?: string[];

  @QueryAddress()
  address?: string;

  @QueryUintString()
  tokenId?: string;

  @QueryUuid()
  id?: string;
}

const pipe = new ValidationPipe({ transform: true });
const run = (metatype: any, value: Record<string, unknown>) =>
  pipe.transform(value, { type: 'query', metatype }).then(
    (v) => ({ ok: true as const, v }),
    (e) => ({ ok: false as const, status: e?.getStatus?.() }),
  );

const valid = {
  page: '1',
  chainId: '1868',
  text: 'abc',
  list: 'a,b',
  address: '0x00000000000000000000000000000000000000AA',
  tokenId: '1',
  id: '7c56d792-f25f-11f1-ad78-0242ac130005',
};

const HOSTILE: unknown[] = [
  "'", "\\'", '$$', '$1', '--', '/*', ';', '%', '\\', '’', '＇',
  'a\u0000b', 'x'.repeat(10_000), '-1', '0', '1.5', '1e309', 'NaN', '0x10',
  '99999999999999999999999999', ['a', 'b'], { a: '1' }, { a: { b: '1' } },
];

describe('query fields (review 3, hostile input)', () => {
  it('the valid control passes', async () => {
    const r = await run(Probe, valid);
    expect(r.ok).toBe(true);
    expect(r.ok && r.v).toMatchObject({
      page: 1,
      chainId: '1868',
      list: ['a', 'b'],
      address: '0x00000000000000000000000000000000000000aa',
    });
  });

  for (const field of Object.keys(valid)) {
    it(`${field}: every hostile value is a 400 or a value of the field's shape`, async () => {
      for (const value of HOSTILE) {
        const r = await run(Probe, { ...valid, [field]: value });
        if (r.ok === false) {
          expect([field, value, r.status]).toEqual([field, value, 400]);
          continue;
        }
        const v = (r.v as any)[field];
        const shaped = {
          page: () => Number.isInteger(v) && v >= 1 && v <= QUERY_PAGE_MAX,
          chainId: () => /^[0-9]{1,10}$/.test(v) && Number(v) <= 2_147_483_647,
          text: () => typeof v === 'string' && v.length <= 200 && !v.includes('\u0000'),
          list: () =>
            Array.isArray(v) &&
            v.every((s: unknown) => typeof s === 'string' && !(s as string).includes('\u0000')),
          address: () => /^0x[0-9a-f]{40}$/.test(v),
          tokenId: () => /^[0-9]+$/.test(v),
          id: () => /^[0-9a-f-]{36}$/i.test(v),
        }[field]!();
        expect([field, value, shaped]).toEqual([field, value, true]);
      }
    });
  }

  it('keywords (T1): empty, NUL, too many, non-strings', async () => {
    const ok = async (keywords: unknown) =>
      (await run(keywordsBaseQueryDTO, { keywords, limit: '10', page: '1' })).ok;
    expect(await ok('')).toBe(true); // no keywords
    expect(await ok("a'b,c\\'d")).toBe(true); // searched for literally
    expect(await ok(['a', 'b'])).toBe(true);
    expect(await ok('a\u0000b')).toBe(false);
    expect(await ok(Array.from({ length: 11 }, (_, i) => `k${i}`).join(','))).toBe(false);
    expect(await ok({ a: '1' })).toBe(false);
    expect(await ok('x'.repeat(201))).toBe(false);
  });

  it('tokenId is the canonical decimal: no leading zeros (W8 H3: `07` missed the stored `7`)', async () => {
    const ok = async (tokenId: string) => (await run(Probe, { ...valid, tokenId })).ok;
    for (const good of ['0', '7', '10', '1'.repeat(78)]) expect([good, await ok(good)]).toEqual([good, true]);
    for (const bad of ['07', '00', '000', '0123', '1'.repeat(79), '']) {
      expect([bad, await ok(bad)]).toEqual([bad, false]);
    }
  });
});
