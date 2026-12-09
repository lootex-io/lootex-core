/**
 * Review 5, V3: the explore price filter refused decimals
 * (`IsNumberString({ no_symbols: true })`), so the collection sidebar's
 * "Min 0.5" emptied the grid with a 400, while the order list's price filters
 * accepted them: two definitions of one thing.
 *
 * 1. The explore DTOs accept the decimals the client sends and refuse what is
 *    not a non-negative decimal.
 * 2. Guard: every price field of every request DTO (a field named price… other
 *    than the currency symbol) is validated by the one definition,
 *    common/validators/price-field.ts (PRICE / PRICE_RANGE), so a new price
 *    field with its own validator is red here.
 */
import 'reflect-metadata';
import * as path from 'path';
import { plainToInstance } from 'class-transformer';
import { getMetadataStorage, validate } from 'class-validator';
import { PRICE, PRICE_RANGE } from '@/common/validators/price-field';
import { dtoFields, requestDtos } from '@/test-support/route-matrix';
import { collectionQueryDTO, keywordsAssetsQueryDTO } from './explore/explore.dto';
import { GetOrderDTO } from './order/order.dto';

const SRC = path.resolve(__dirname, '../..');

const errorsOf = async (cls: Function, query: Record<string, unknown>) => {
  const dto = plainToInstance(cls as new () => object, { page: '1', limit: '10', ...query });
  const errors = await validate(dto, { whitelist: true, forbidNonWhitelisted: true });
  return errors.map((e) => e.property);
};

describe('V3: request prices are decimals, one definition', () => {
  const VALID = ['0', '0.5', '2.25', '10', '0.000000000000000001', '123456789012345678901234567890'];
  const INVALID = ['-1', '-0.5', '1e3', '.5', '1.', ' 1', '0x10', '1,5', 'NaN', '1.0000000000000000001'];

  for (const cls of [keywordsAssetsQueryDTO, collectionQueryDTO]) {
    it(`${cls.name}: priceMin / priceMax accept the client's decimals`, async () => {
      for (const value of VALID) {
        expect(await errorsOf(cls, { chainId: '1868', priceMin: value, priceMax: value })).toEqual([]);
      }
    });

    it(`${cls.name}: anything else is a 400`, async () => {
      for (const value of INVALID) {
        expect(await errorsOf(cls, { chainId: '1868', priceMin: value })).toEqual(['priceMin']);
      }
    });
  }

  it('GetOrderDTO price filters take the same values', async () => {
    for (const value of VALID) {
      expect(await errorsOf(GetOrderDTO, { priceGte: value, priceBetween: `${value},${value}` })).toEqual([]);
    }
    for (const value of INVALID) {
      expect(await errorsOf(GetOrderDTO, { priceGte: value })).toEqual(['priceGte']);
    }
  });

  it('guard: every price field of a request DTO uses PRICE / PRICE_RANGE and nothing else numeric', () => {
    const offenders: string[] = [];
    let checked = 0;
    for (const { dto } of requestDtos(SRC)) {
      for (const field of dtoFields(dto, 'query')) {
        if (!/^price(?!symbol)/i.test(field.name) || field.name.includes('.')) continue;
        checked++;
        const metas = getMetadataStorage()
          .getTargetValidationMetadatas(dto, undefined as unknown as string, true, false)
          .filter((m) => m.propertyName === field.name);
        const usesPrice = metas.some(
          (m) =>
            m.name === 'matches' &&
            (m.constraints?.[0] === PRICE || m.constraints?.[0] === PRICE_RANGE),
        );
        const numeric = metas.filter((m) => /number|numeric|decimal|int/i.test(m.name ?? ''));
        if (!usesPrice || numeric.length) {
          offenders.push(`${dto.name}.${field.name}: ${metas.map((m) => m.name).join(', ')}`);
        }
      }
    }
    expect(checked).toBeGreaterThanOrEqual(8);
    expect(offenders).toEqual([]);
  });
});
