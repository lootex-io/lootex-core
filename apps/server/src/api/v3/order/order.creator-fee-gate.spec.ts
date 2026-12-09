/**
 * Review 4, U17 / U2: the creator fee of the shape context. The gate
 * `Number(creatorFee) > 0` failed open: a negative or malformed stored value
 * meant "no creator fee" and the order was accepted without it. Now the shared
 * `creatorFeeRule`: misconfigured → the order is refused (fail closed); a zero
 * / missing recipient → fee disabled (as on the client).
 */
import { HttpException } from '@nestjs/common';
import { OrderService } from './order.service';

const NFT = `0x${'72'.repeat(20)}`;
const CREATOR = `0x${'C0'.repeat(20)}`;
const ZERO = `0x${'0'.repeat(40)}`;

const contextFor = (collection: Record<string, unknown> | null) => {
  const service = Object.assign(Object.create(OrderService.prototype), {
    logger: { debug: jest.fn(), log: jest.fn(), warn: jest.fn(), error: jest.fn() },
    currencyRepository: { findAll: jest.fn(async () => []) },
    collectionRepository: { findOne: jest.fn(async () => collection) },
  }) as OrderService;
  return service.orderShapeContext({
    offer: [{ itemType: 2, token: NFT }],
    consideration: [],
  });
};

describe('orderShapeContext: the creator fee fails closed (U17)', () => {
  it.each([['-1'], ['abc'], ['1e-7'], ['11'], ['2.555']])(
    'a stored creator fee %p refuses the order',
    async (creatorFee) => {
      await expect(
        contextFor({ isCreatorFee: true, creatorFee, creatorFeeAddress: CREATOR }),
      ).rejects.toBeInstanceOf(HttpException);
    },
  );

  it.each([
    ['a zero recipient', { isCreatorFee: true, creatorFee: '5', creatorFeeAddress: ZERO }],
    ['no recipient', { isCreatorFee: true, creatorFee: '5', creatorFeeAddress: null }],
    ['switched off', { isCreatorFee: false, creatorFee: '-1', creatorFeeAddress: CREATOR }],
    ['0 %', { isCreatorFee: true, creatorFee: '0.00', creatorFeeAddress: CREATOR }],
    ['no collection row', null],
  ])('%s: no creator fee', async (_, collection) => {
    const ctx = await contextFor(collection);
    expect(ctx.fees?.creator?.(NFT)).toBeNull();
  });

  it('a valid fee is the canonical rule, recipient lower-case', async () => {
    const ctx = await contextFor({ isCreatorFee: true, creatorFee: '2.50', creatorFeeAddress: CREATOR });
    expect(ctx.fees?.creator?.(NFT)).toEqual({ recipient: CREATOR.toLowerCase(), percent: '2.5' });
  });
});
