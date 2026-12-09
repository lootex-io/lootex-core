/**
 * Review 6.
 *
 * X15: `PUT collections/:slug` checked the fee-recipient deny-list
 * (decisions 40, 49) only against an address the body carried. A body that
 * (re)enabled the fee, or raised it, without sending an address re-activated
 * a stored recipient that is a currency / Seaport / collection contract (a
 * fee paid there is lost). The EFFECTIVE recipient (sent ?? stored) is
 * checked whenever the fee is active.
 *
 * Decision 60 (orchestrator default, NOT yet confirmed by the product owner):
 * an account that does not own the collection is answered 403 (it was 400).
 */
import { HttpException } from '@nestjs/common';
import { ActiveChainConfig } from '@/common/utils/chain.config';
import { CollectionController } from './collection.controller';
import { CollectionDao } from '@/core/dao/collection-dao';

const OWNER = '0x00000000000000000000000000000000000000aa';
const OTHER = '0x00000000000000000000000000000000000000bb';
const CONTRACT = '0x00000000000000000000000000000000000000cc';
const USDC = '0x00000000000000000000000000000000000000ee';

const row = (stored: Record<string, unknown>) => {
  const values: Record<string, unknown> = {
    id: 'c1',
    slug: `soneium:${CONTRACT}`,
    chainId: ActiveChainConfig.id,
    contractAddress: CONTRACT,
    isCreatorFee: true,
    creatorFee: '2.5',
    creatorFeeAddress: OWNER,
    ...stored,
  };
  return {
    values,
    ...values,
    set: jest.fn((key: string, value: unknown) => {
      values[key] = value;
    }),
    save: jest.fn(async () => undefined),
  };
};

const controllerWith = (r: ReturnType<typeof row>, isOwner = true) =>
  Object.assign(Object.create(CollectionController.prototype), {
    logger: { debug: jest.fn(), error: jest.fn() },
    collectionService: {
      getCollectionBySlug: jest.fn(async () => r),
      isAccountIsCollectionOwner: jest.fn(async () => isOwner),
    },
    // review 7, Y1: the cached answers are dropped from the cache store
    responseCache: { delByPattern: jest.fn(async () => 0) },
    // the real deny-list rule, the currency table stubbed (one currency contract)
    collectionDao: Object.assign(Object.create(CollectionDao.prototype), {
      sequelizeInstance: { query: jest.fn(async () => [{ address: USDC }]) },
    }),
  }) as CollectionController;

const put = async (r: ReturnType<typeof row>, body: Record<string, unknown>, isOwner = true) => {
  try {
    await controllerWith(r, isOwner).updateCollection(
      { slug: r.values.slug as string },
      body as never,
      { id: 'a1' } as never,
    );
    return 200;
  } catch (error) {
    return error instanceof HttpException ? error.getStatus() : -1;
  }
};

describe('X15: the effective creator fee recipient is checked whenever the fee is active', () => {
  it.each([
    ['re-enabling the fee', { isCreatorFee: false }, { isCreatorFee: true }],
    ['raising the fee', {}, { creatorFee: '3' }],
    ['an unrelated edit while the fee is active', {}, { name: 'Renamed' }],
  ])('%s with a stored currency contract as recipient is a 400', async (_label, stored, body) => {
    const r = row({ creatorFeeAddress: USDC, ...stored });
    expect(await put(r, body)).toBe(400);
    expect(r.save).not.toHaveBeenCalled();
  });

  it('the collection contract stored as recipient is refused the same way', async () => {
    const r = row({ creatorFeeAddress: CONTRACT, isCreatorFee: false });
    expect(await put(r, { isCreatorFee: true })).toBe(400);
  });

  it('switching the fee off, or sending a new recipient, is accepted', async () => {
    const off = row({ creatorFeeAddress: USDC });
    expect(await put(off, { isCreatorFee: false })).toBe(200);
    expect(off.values.isCreatorFee).toBe(false);

    const zero = row({ creatorFeeAddress: USDC });
    expect(await put(zero, { creatorFee: '0' })).toBe(200);

    const replaced = row({ creatorFeeAddress: USDC, isCreatorFee: false });
    expect(await put(replaced, { isCreatorFee: true, creatorFeeAddress: OTHER })).toBe(200);
    expect(replaced.values.creatorFeeAddress).toBe(OTHER);
  });

  it('an inactive fee with a denied stored recipient does not block other edits', async () => {
    const r = row({ creatorFeeAddress: USDC, isCreatorFee: false });
    expect(await put(r, { name: 'Renamed' })).toBe(200);
  });

  it('a sent denied recipient is still refused, fee on or off', async () => {
    expect(await put(row({}), { creatorFeeAddress: USDC })).toBe(400);
    expect(await put(row({ isCreatorFee: false }), { creatorFeeAddress: USDC })).toBe(400);
  });
});

describe('decision 60: editing a collection one does not own', () => {
  it('is answered 403 and changes nothing', async () => {
    const r = row({});
    expect(await put(r, { name: 'n' }, false)).toBe(403);
    expect(r.save).not.toHaveBeenCalled();
  });
});
