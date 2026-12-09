/**
 * Product default (review 6, decision of the coordinator's list): `page` and
 * `limit` are optional with documented server defaults — page 1, limit 20
 * (clamped to the route's maximum). Review 5 found them required in practice:
 * the DTOs documented defaults that never applied, because class-transformer
 * runs a field's @Transform only for a key the request carries, and the
 * absent key then failed @IsInt (400).
 *
 * Guard over every request DTO with a `page` or `limit` field (found through
 * the controllers' metadata, so a new paginated DTO is covered): without the
 * keys it validates and carries the defaults; `page=1&limit=20` gives the
 * same; an invalid value is still a 400 (X23: never a silent default).
 * The client SDK documents the same defaults (PAGINATION_DEFAULTS,
 * apps/client/src/sdk/api/endpoints/utils.ts); e2e/tests/30-client-contract
 * sends a list request without them and checks the answer's pagination.
 */
import 'reflect-metadata';
import * as path from 'path';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { dtoFields, requestDtos } from '@/test-support/route-matrix';
import { PAGINATION_DEFAULTS } from './query-fields';

const SRC = path.resolve(__dirname, '../..');

const paginated = requestDtos(SRC)
  .filter(({ in: where }) => where === 'query')
  .filter(({ dto }) =>
    dtoFields(dto, 'query').some((f) => f.name === 'page' || f.name === 'limit'),
  );

const errorsOn = async (dto: object, fields: string[]) =>
  (await validate(dto)).map((e) => e.property).filter((p) => fields.includes(p));

describe('page / limit are optional with the documented defaults', () => {
  it('finds the paginated request DTOs', () => {
    expect(paginated.length).toBeGreaterThanOrEqual(8);
  });

  for (const { dto, users } of paginated) {
    it(`${dto.name} (${users[0]}): absent page / limit are page ${PAGINATION_DEFAULTS.page}, limit ${PAGINATION_DEFAULTS.limit}`, async () => {
      const fields = dtoFields(dto, 'query').map((f) => f.name);
      const own = ['page', 'limit'].filter((f) => fields.includes(f));
      const absent = plainToInstance(dto as new () => object, {}) as Record<string, unknown>;
      expect(await errorsOn(absent, own)).toEqual([]);
      const sent = plainToInstance(dto as new () => object, {
        page: `${PAGINATION_DEFAULTS.page}`,
        limit: `${PAGINATION_DEFAULTS.limit}`,
      }) as Record<string, unknown>;
      for (const field of own) {
        expect([field, absent[field]]).toEqual([field, sent[field]]);
      }
      if (own.includes('page')) expect(absent.page).toBe(PAGINATION_DEFAULTS.page);
      if (own.includes('limit')) expect(absent.limit).toBe(PAGINATION_DEFAULTS.limit);
    });

    it(`${dto.name}: an invalid page / limit is still refused`, async () => {
      const fields = dtoFields(dto, 'query').map((f) => f.name);
      for (const field of ['page', 'limit'].filter((f) => fields.includes(f))) {
        for (const bad of ['abc', '0', '-1', 'x1']) {
          const instance = plainToInstance(dto as new () => object, { [field]: bad });
          expect([field, bad, await errorsOn(instance, [field])]).toEqual([field, bad, [field]]);
        }
      }
    });
  }
});

describe('the list answer states the defaults it used', () => {
  // the interceptors parse the RAW query (before the pipe): absent is NaN
  it('pagination(count, NaN, NaN) is page 1 / 20 per page', () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { pagination, parseLimit } = require('@/common/utils/pagination');
    expect(pagination(45, parseInt(undefined as unknown as string, 10), parseLimit(undefined))).toEqual({
      page: PAGINATION_DEFAULTS.page,
      limitPerPage: PAGINATION_DEFAULTS.limit,
      count: 45,
      totalPage: 3,
    });
    expect(pagination(45, 2, 10)).toEqual({ page: 2, limitPerPage: 10, count: 45, totalPage: 5 });
  });
});
