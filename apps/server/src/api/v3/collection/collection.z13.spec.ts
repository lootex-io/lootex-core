/**
 * Review 8, Z13.
 *
 * (1) `PUT collections/:slug` refused to switch the creator fee OFF when the
 * stored recipient is one the deny-list refuses (decision 58 switches such a
 * fee off at start and asks the owner to act): the dialog and any full-form
 * client send the stored address back with `isCreatorFee: false`, and the
 * sent address was checked whatever the fee. Now the deny-list is not applied
 * to the stored recipient sent back unchanged while the fee is not active.
 *
 * (2) Every writer of the fee columns purges the cached answers through ONE
 * helper (`purgeCollectionFeeAnswers`); a static guard fails on a file that
 * writes a fee column without calling it.
 */
import * as fs from 'fs';
import * as path from 'path';
import { HttpException } from '@nestjs/common';
import { ActiveChainConfig } from '@/common/utils/chain.config';
import { CollectionController } from './collection.controller';
import { CollectionDao } from '@/core/dao/collection-dao';
import { COLLECTION_FEE_ANSWER_PATTERNS, purgeCollectionFeeAnswers } from './collection-fee-cache';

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

const cache = () => ({ delByPattern: jest.fn(async (_pattern: string) => 2), healthCheck: jest.fn(async () => true), enabled: true });

const put = async (r: ReturnType<typeof row>, body: Record<string, unknown>, responseCache = cache()) => {
  const controller = Object.assign(Object.create(CollectionController.prototype), {
    logger: { debug: jest.fn(), error: jest.fn() },
    collectionService: {
      getCollectionBySlug: jest.fn(async () => r),
      isAccountIsCollectionOwner: jest.fn(async () => true),
    },
    responseCache,
    collectionDao: Object.assign(Object.create(CollectionDao.prototype), {
      sequelizeInstance: { query: jest.fn(async () => [{ address: USDC }]) },
    }),
  }) as CollectionController;
  try {
    await controller.updateCollection({ slug: r.values.slug as string }, body as never, { id: 'a1' } as never);
    return 200;
  } catch (error) {
    return error instanceof HttpException ? error.getStatus() : -1;
  }
};

describe('Z13: a fee whose stored recipient is refused can be switched off with a full form', () => {
  it.each([
    ['switching it off, the stored address sent back', { isCreatorFee: false, creatorFee: 2.5, creatorFeeAddress: USDC }],
    ['the stored address sent back in another case', { isCreatorFee: false, creatorFee: 2.5, creatorFeeAddress: USDC.toUpperCase().replace('0X', '0x') }],
    ['setting it to 0, the stored address sent back', { isCreatorFee: true, creatorFee: 0, creatorFeeAddress: USDC }],
  ])('%s: 200, saved off, the recipient kept', async (_label, body) => {
    const r = row({ creatorFeeAddress: USDC });
    expect(await put(r, body)).toBe(200);
    expect(r.save).toHaveBeenCalled();
    expect(r.values.creatorFeeAddress).toBe(USDC);
  });

  it('decision 58 already switched it off: the dialog saves the same state', async () => {
    const r = row({ creatorFeeAddress: USDC, isCreatorFee: false });
    expect(await put(r, { isCreatorFee: false, creatorFee: 2.5, creatorFeeAddress: USDC })).toBe(200);
  });

  it('not weakened: turning it on with the refused stored address, or sending a different refused one, is 400', async () => {
    expect(await put(row({ creatorFeeAddress: USDC, isCreatorFee: false }), { isCreatorFee: true, creatorFeeAddress: USDC })).toBe(400);
    expect(await put(row({ creatorFeeAddress: OWNER }), { isCreatorFee: false, creatorFeeAddress: USDC })).toBe(400);
    expect(await put(row({ creatorFeeAddress: OTHER, isCreatorFee: false }), { creatorFeeAddress: CONTRACT })).toBe(400);
  });

  it('a saved change purges every cached answer that carries fee settings', async () => {
    const responseCache = cache();
    expect(await put(row({ creatorFeeAddress: USDC }), { isCreatorFee: false, creatorFeeAddress: USDC }, responseCache)).toBe(200);
    expect(responseCache.delByPattern.mock.calls.map(([p]) => p)).toEqual([...COLLECTION_FEE_ANSWER_PATTERNS]);
  });
});

describe('Z13: purgeCollectionFeeAnswers', () => {
  it('deletes every pattern and reports whether the store answered', async () => {
    const c = cache();
    expect(await purgeCollectionFeeAnswers(c)).toEqual({ deleted: 4, ok: true });
    c.healthCheck.mockResolvedValueOnce(false);
    expect((await purgeCollectionFeeAnswers(c)).ok).toBe(false);
  });

  it('no cache store configured: nothing to purge, ok', async () => {
    expect(await purgeCollectionFeeAnswers(undefined)).toEqual({ deleted: 0, ok: true });
    expect(await purgeCollectionFeeAnswers({ ...cache(), enabled: false })).toEqual({ deleted: 0, ok: true });
  });
});

/**
 * The class guard: a source file that writes a collection fee column (SQL
 * `is_creator_fee` / `creator_fee` / `creator_fee_address` in an UPDATE /
 * INSERT, or `.set('isCreatorFee' | 'creatorFee' | 'creatorFeeAddress', ...)`)
 * must call `purgeCollectionFeeAnswers`. Exceptions: a new row (findOrCreate
 * defaults: nothing about it is cached yet) and the migration-style SQL of
 * tests / seeds.
 */
describe('Z13 guard: every writer of the collection fee columns purges the cached answers', () => {
  const SRC = path.resolve(__dirname, '../../..');
  const files = (dir: string): string[] =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) return e.name === 'test-support' ? [] : files(full);
      return /\.ts$/.test(e.name) && !/\.(spec|dbtest|test)\.ts$/.test(e.name) ? [full] : [];
    });
  const SQL_WRITE = /\b(UPDATE\s+collections\b[\s\S]{0,400}?\bSET\b[\s\S]{0,400}?\b(is_creator_fee|creator_fee_address|creator_fee)\b\s*=|INSERT\s+INTO\s+collections\b[^;]*\b(is_creator_fee|creator_fee)\b)/i;
  const MODEL_WRITE = /\.set\(\s*['"](isCreatorFee|creatorFee|creatorFeeAddress)['"]/;

  it('finds the known writers, and each calls the helper', () => {
    const writers = files(SRC).filter((f) => {
      const text = fs.readFileSync(f, 'utf8');
      return SQL_WRITE.test(text) || MODEL_WRITE.test(text);
    });
    const rel = writers.map((f) => path.relative(SRC, f)).sort();
    // when switched on (review 8): the PUT handler and the decision-58 start-up job
    expect(rel).toEqual(['api/v3/collection/collection.controller.ts', 'configuration/marketplace-contracts.ts']);
    const missing = writers.filter((f) => !/purgeCollectionFeeAnswers\(/.test(fs.readFileSync(f, 'utf8')));
    expect(missing.map((f) => path.relative(SRC, f))).toEqual([]);
  });
});
