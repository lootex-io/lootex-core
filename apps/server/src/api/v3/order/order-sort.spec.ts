/**
 * S1 (second review): `GET api/v3/orders?sortBy=…` accepts only allow-listed
 * sorts; everything else is a 400 before any query runs. Values are produced
 * by the HTTP layer's own query parser (parseQueryString) and global pipe.
 */
import 'reflect-metadata';
import { ArgumentMetadata, BadRequestException } from '@nestjs/common';
import { parseQueryString } from '@/common/validators/query-string';
import { RequestValidationPipe } from '@/common/validators/request-validation.pipe';
import { GetOrderDTO } from './order.dto';
import { ORDER_SORTS, orderSortOf } from './order-sort';

// the HTTP layer's own query parser and global pipe (main.ts via http-input.ts)
const parseQuery = parseQueryString;
const pipe = new RequestValidationPipe();
const meta: ArgumentMetadata = { type: 'query', metatype: GetOrderDTO, data: '' };
const run = (query: string) =>
  pipe.transform({ limit: '10', page: '1', ...parseQuery(query) }, meta) as Promise<GetOrderDTO>;
const q = encodeURIComponent;

describe('GET orders sortBy (S1)', () => {
  it.each([
    [`sortBy[0][0]=id&sortBy[0][1]=${q('ASC; SELECT pg_sleep(5)--')}`],
    [`sortBy[0][0]=${q('id"; SELECT pg_sleep(5)--')}&sortBy[0][1]=ASC`],
    ['sortBy[0][0]=signature&sortBy[0][1]=DESC'],
    ['sortBy[0][0][0]=id&sortBy[0][1]=desc'],
    ['sortBy[0][0][0][0]=id&sortBy[0][0][0][1]=DESC'],
    [`sortBy[0][0][val]=${q('(SELECT 1)')}&sortBy[0][1]=ASC`],
    [`sortBy[0][val]=${q('(SELECT 1)')}`],
    ['sortBy[0][0][model]=Account&sortBy[0][1]=id&sortBy[0][2]=ASC'],
    ['sortBy[0][0]=price&sortBy[0][1]=ASC&sortBy[0][2]=x'],
    ['sortBy[a]=b'],
    [`sortBy=${'x'.repeat(5000)}`],
    ['sortBy[0][0]=price&sortBy[0][1]=sideways'],
    ['sortBy=price:ASC,price:DESC,endTime:ASC,endTime:DESC,createdAt:ASC'],
  ])('rejects case #%#', async (query) => {
    await expect(run(query)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('accepts the pairs the client sends and maps them to constants', async () => {
    const dto = await run(
      'sortBy[0][0]=perPrice&sortBy[0][1]=desc&sortBy[1][0]=endTime&sortBy[1][1]=ASC',
    );
    expect(dto.sortBy).toEqual(['perPrice:DESC', 'endTime:ASC']);
    expect(orderSortOf(dto.sortBy)).toEqual([
      ['perPrice', 'DESC'],
      ['endTime', 'ASC'],
      ['id', 'ASC'],
    ]);
    expect(orderSortOf(dto.sortBy)[0]).not.toBe(ORDER_SORTS['perPrice:DESC']);
  });

  it('accepts the key form and no sortBy at all', async () => {
    expect((await run('sortBy=price:ASC')).sortBy).toEqual(['price:ASC']);
    expect((await run('')).sortBy).toBeUndefined();
    expect(orderSortOf(undefined)).toEqual([['id', 'ASC']]); // W5 H3
  });
});

describe('decision 6 (product owner 2026-12-08): price sorts', () => {
  it('listings, and lists not limited to offers, sort by the gross price columns', () => {
    expect(orderSortOf(['price:ASC', 'perPrice:DESC'], 'listing')).toEqual([
      ['price', 'ASC'],
      ['perPrice', 'DESC'],
      ['id', 'ASC'],
    ]);
    expect(orderSortOf(['perPrice:ASC'])).toEqual([['perPrice', 'ASC'], ['id', 'ASC']]);
  });

  it('offers sort price / perPrice by what they net the seller; other keys unchanged', () => {
    const [perPrice, price, endTime] = orderSortOf(
      ['perPrice:DESC', 'price:ASC', 'endTime:ASC'],
      'offer',
    ) as any[];
    const sqlOf = (item: any) => String(item[0].val);
    expect(sqlOf(perPrice)).toContain('SELECT o.per_price FROM seaport_order o WHERE o.id = "SeaportOrder".id');
    expect(sqlOf(perPrice)).toContain('fee.side = 1');
    expect(sqlOf(price)).toContain('SELECT o.price FROM seaport_order o');
    for (const item of [perPrice, price]) {
      expect(sqlOf(item)).not.toMatch(/\bso\./);
    }
    expect(perPrice[1]).toBe('DESC NULLS LAST');
    expect(price[1]).toBe('ASC NULLS LAST');
    expect(endTime).toEqual(['endTime', 'ASC']);
  });
});

describe('W5 H3 (review 4): every sort ends with a unique key', () => {
  it('no sortBy: id ASC alone', () => {
    expect(orderSortOf(undefined)).toEqual([['id', 'ASC']]);
  });

  it.each([[undefined], ['listing'], ['offer']])('category %s: every key list ends with id ASC', (category) => {
    for (const key of Object.keys(ORDER_SORTS) as (keyof typeof ORDER_SORTS)[]) {
      const order = orderSortOf([key], category) as any[];
      expect(order).toHaveLength(2);
      expect(order[order.length - 1]).toEqual(['id', 'ASC']);
    }
  });
});
