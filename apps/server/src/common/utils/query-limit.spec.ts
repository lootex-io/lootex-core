/**
 * R16: every list endpoint has an upper bound on `limit` (GET orders had none:
 * `limit=1000000` asked Postgres for a million orders and their assets).
 */
import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { queryLimit, queryLimitUpTo } from './utils.pure';
import { RESTRICTED_LIMIT } from './constants';
import {
  GetAccountOrderReceiveDTO,
  GetOrderDTO,
  GetOrderHistoryDTO,
} from '@/api/v3/order/order.dto';
import { GetTradingBoardDTO } from '@/api/v3/collection/collection.dto';
import { keywordsAssetsQueryDTO } from '@/api/v3/explore/explore.dto';

describe('list limits', () => {
  it('queryLimit clamps to RESTRICTED_LIMIT and defaults to 20 when absent', () => {
    expect(queryLimit({ value: 1_000_000 })).toBe(RESTRICTED_LIMIT);
    expect(queryLimit({ value: undefined })).toBe(20);
    expect(queryLimit({ value: null })).toBe(20);
    expect(queryLimit({ value: '' })).toBe(20);
    expect(queryLimit({ value: 7 })).toBe(7);
    expect(queryLimit({ value: '7' })).toBe(7);
  });

  // review 6, X23: invalid input is an error (NaN -> @IsInt 400), never the default
  it('queryLimit: a present value that is not a positive integer is NaN (a 400), not 20', () => {
    for (const value of [NaN, -5, 0, 1.5, 'abc', '-5', '1.5', '1e3', {}, [], true]) {
      expect(queryLimit({ value })).toBeNaN();
    }
  });

  it('queryLimitUpTo(max) clamps to max', () => {
    expect(queryLimitUpTo(100)({ value: 1_000_000 })).toBe(100);
    expect(queryLimitUpTo(100)({ value: 1 })).toBe(1);
    expect(queryLimitUpTo(100)({ value: 0 })).toBeNaN();
  });

  it.each([
    ['GET orders', GetOrderDTO, 100],
    ['GET orders/history', GetOrderHistoryDTO, RESTRICTED_LIMIT],
    ['GET orders/account/received-offer', GetAccountOrderReceiveDTO, RESTRICTED_LIMIT],
    ['GET collections/trading-board', GetTradingBoardDTO, RESTRICTED_LIMIT],
    ['GET explore/assets', keywordsAssetsQueryDTO, RESTRICTED_LIMIT],
  ])('%s: limit=1000000 is clamped', (_route, dto: any, max) => {
    const parsed = plainToInstance(dto, { limit: '1000000', page: '1' }) as { limit: number };
    expect(parsed.limit).toBeLessThanOrEqual(max as number);
    expect(parsed.limit).toBeGreaterThan(0);
  });
});
