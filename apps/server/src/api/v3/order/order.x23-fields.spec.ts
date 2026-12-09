/**
 * Review 6, X23: enum query fields, the sync-transaction body and the creator
 * fee recipient refuse what they do not understand (400) instead of dropping
 * it, and still accept every spelling a caller sends.
 */
import 'reflect-metadata';
import { HttpException } from '@nestjs/common';
import { RequestValidationPipe } from '@/common/validators/request-validation.pipe';
import { CollectionUpdateDTO } from '@/api/v3/collection/collection.dto';
import { CreateOrderDTO, GetAccountOrderReceiveDTO, GetOrderDTO, SyncTransactionDto } from './order.dto';

const pipe = new RequestValidationPipe();
const run = (metatype: Function, value: object, type: 'query' | 'body' = 'query') =>
  pipe.transform(value, { type, metatype: metatype as never, data: undefined });
const status = async (promise: Promise<unknown>) => {
  try {
    await promise;
    return 200;
  } catch (error) {
    return error instanceof HttpException ? error.getStatus() : -1;
  }
};
const LIST = { limit: '10', page: '1' };

describe('X23: GET orders enum fields', () => {
  it.each([
    ['LISTING', 'listing'],
    ['listing', 'listing'],
    ['OFFER', 'offer'],
    ['Offer', 'offer'],
  ])('category=%s is %s', async (sent, expected) => {
    expect(await run(GetOrderDTO, { ...LIST, category: sent })).toMatchObject({ category: expected });
  });

  it.each([
    ['Collection', 'Collection'], // what the client's collection-offers tab sends; it was dropped
    ['COLLECTION', 'Collection'],
    ['normal', 'Normal'],
    ['Specify', 'Specify'],
  ])('offerType=%s is %s (GET orders and received-offer)', async (sent, expected) => {
    expect(await run(GetOrderDTO, { ...LIST, offerType: sent })).toMatchObject({ offerType: expected });
    expect(await run(GetAccountOrderReceiveDTO, { ...LIST, offerType: sent })).toMatchObject({
      offerType: expected,
    });
  });

  it.each([
    ['category', 'nonsense'],
    ['category', 'collection_offer'],
    ['category', 'COLLECTION_OFFER'],
    ['category', 'constructor'],
    ['offerType', 'bogus'],
    ['offerType', '__proto__'],
  ])('%s=%s is a 400 (it was dropped: the list was unfiltered)', async (field, value) => {
    expect(await status(run(GetOrderDTO, { ...LIST, [field]: value }))).toBe(400);
  });

  it('limit=abc is a 400 (it was 20)', async () => {
    expect(await status(run(GetOrderDTO, { limit: 'abc', page: '1' }))).toBe(400);
    expect(await run(GetOrderDTO, { limit: '5', page: '1' })).toMatchObject({ limit: 5 });
  });

  it('POST orders category: LISTING / listing accepted, other values 400', async () => {
    const dto = await run(CreateOrderDTO, { category: 'LISTING' }, 'body').catch((e) => e);
    // the other required fields are missing, but not because of category
    const messages = JSON.stringify((dto as HttpException).getResponse?.());
    expect(messages).not.toMatch(/category/);
    const bad = await run(CreateOrderDTO, { category: 'nope' }, 'body').catch((e) => e);
    expect(JSON.stringify((bad as HttpException).getResponse())).toMatch(/category must be one of/);
  });
});

describe('X23: PUT orders/sync/:chainId/:txHash body is a validated class', () => {
  it('no body / {} / a swap report pass', async () => {
    expect(await status(run(SyncTransactionDto, {}, 'body'))).toBe(200);
    expect(
      await run(
        SyncTransactionDto,
        { type: 'swap', data: { tokenIn: 'MNT', tokenOut: 'FRENS', amountIn: '0.1', amountOut: '0.2' } },
        'body',
      ),
    ).toBeInstanceOf(SyncTransactionDto);
  });

  it.each([
    ['an unknown type', { type: 'mint' }],
    ['ip from the body', { ip: '1.2.3.4' }],
    ['an unknown field', { foo: 1 }],
    ['data not an object', { data: 'x' }],
    ['data an array', { data: [] }],
    ['an unknown data field', { data: { evil: 1 } }],
    ['a 10 kB token', { data: { tokenIn: 'x'.repeat(10_000) } }],
    ['a non-string amount', { data: { amountIn: { $gt: 1 } } }],
  ])('%s is a 400', async (_label, body) => {
    expect(await status(run(SyncTransactionDto, body, 'body'))).toBe(400);
  });
});

describe('X23: PUT collections/:slug creatorFeeAddress', () => {
  it.each([
    ['a number', 123],
    ['true', true],
    ['an object', { a: 1 }],
    ['an array', ['0x00000000000000000000000000000000000000aa']],
  ])('%s is a 400 (it became null and cleared the stored recipient)', async (_label, value) => {
    expect(await status(run(CollectionUpdateDTO, { creatorFeeAddress: value }, 'body'))).toBe(400);
  });

  it("null / '' still clear it, an address is lower-cased, absent stays absent", async () => {
    expect(await run(CollectionUpdateDTO, { creatorFeeAddress: null }, 'body')).toMatchObject({
      creatorFeeAddress: null,
    });
    expect(await run(CollectionUpdateDTO, { creatorFeeAddress: '' }, 'body')).toMatchObject({
      creatorFeeAddress: null,
    });
    expect(
      await run(CollectionUpdateDTO, { creatorFeeAddress: '0x00000000000000000000000000000000000000AA' }, 'body'),
    ).toMatchObject({ creatorFeeAddress: '0x00000000000000000000000000000000000000aa' });
    const absent = (await run(CollectionUpdateDTO, {}, 'body')) as CollectionUpdateDTO;
    expect(absent.creatorFeeAddress).toBeUndefined();
  });
});
