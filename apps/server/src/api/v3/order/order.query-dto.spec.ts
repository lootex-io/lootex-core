/**
 * W1 handoff item 5 (e2e/tests/21-hostile-input.test.ts): every hostile value
 * of a query field of GET orders / orders/history / orders/account/received-offer
 * is a 400 from the validation pipe, never a database error (500) later.
 * Values come through the HTTP layer's own query parser and global pipe.
 */
import 'reflect-metadata';
import { ArgumentMetadata, BadRequestException } from '@nestjs/common';
import { parseQueryString } from '@/common/validators/query-string';
import { RequestValidationPipe } from '@/common/validators/request-validation.pipe';
import {
  GetAccountOrderReceiveDTO,
  GetOrderDTO,
  GetOrderHistoryDTO,
} from './order.dto';

// the HTTP layer's own query parser and global pipe (main.ts via http-input.ts)
const parseQuery = parseQueryString;
const pipe = new RequestValidationPipe();
const run = (metatype: any, query: string) =>
  pipe.transform(
    { limit: '10', page: '1', ...parseQuery(query) },
    { type: 'query', metatype, data: '' } as ArgumentMetadata,
  );
const q = encodeURIComponent;
const HOSTILE = [`x'`, `1' OR '1'='1`, '-1', '99999999999999999999', 'a%00b', 'x[]=1'];

describe('GET orders query fields', () => {
  it.each([
    'hash',
    'orderType',
    'startTimeLt',
    'startTimeGt',
    'endTimeLt',
    'endTimeGt',
    'exchangeAddress',
    'isFillable',
    'isCancelled',
    'isExpired',
    'priceBetween',
    'priceNotBetween',
    'priceGt',
    'page',
    'tokenId',
  ])('%s: hostile values are a 400', async (field) => {
    // a 20-digit number is a valid price / token id (numeric, uint256 text)
    const values = ['priceGt', 'tokenId'].includes(field)
      ? HOSTILE.filter((v) => !/^[0-9]+$/.test(v))
      : HOSTILE;
    for (const value of values) {
      await expect(run(GetOrderDTO, `${field}=${q(value)}`)).rejects.toBeInstanceOf(
        BadRequestException,
      );
    }
    // an array where a scalar is expected
    await expect(run(GetOrderDTO, `${field}[]=1&${field}[]=2`)).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('free text: too long or with NUL is a 400', async () => {
    for (const field of ['offererUsername', 'currencySymbol']) {
      await expect(run(GetOrderDTO, `${field}=${'x'.repeat(201)}`)).rejects.toBeInstanceOf(
        BadRequestException,
      );
      await expect(run(GetOrderDTO, `${field}=a%00b`)).rejects.toBeInstanceOf(
        BadRequestException,
      );
    }
  });

  it('the values the client sends are accepted and typed', async () => {
    const dto = (await run(
      GetOrderDTO,
      `hash=0x${'ab'.repeat(32)}&isFillable=true&isCancelled=false&orderType=1&endTimeGt=1700000000&priceBetween=0.1,2&exchangeAddress=0x${'AB'.repeat(20)}`,
    )) as GetOrderDTO;
    expect(dto.isFillable).toBe(true);
    expect(dto.isCancelled).toBe(false);
    expect(dto.orderType).toBe(1);
    expect(dto.endTimeGt).toBe(1700000000);
    expect(dto.exchangeAddress).toBe(`0x${'ab'.repeat(20)}`);
    expect(dto.page).toBe(1);
  });
});

describe('GET orders/history query fields', () => {
  it.each([
    'contractAddress',
    'fromAddress',
    'toAddress',
    'userAddress',
    'recentDays',
    'startTimeLt',
    'startTimeGt',
    'platformType',
    'page',
  ])('%s: hostile values are a 400', async (field) => {
    for (const value of HOSTILE) {
      await expect(run(GetOrderHistoryDTO, `${field}=${q(value)}`)).rejects.toBeInstanceOf(
        BadRequestException,
      );
    }
    await expect(
      run(GetOrderHistoryDTO, `${field}[]=1&${field}[]=2`),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('accepts addresses, days, ISO times and a platform type', async () => {
    const dto = (await run(
      GetOrderHistoryDTO,
      `fromAddress=0x${'AB'.repeat(20)}&recentDays=7&startTimeGt=2026-01-01T00:00:00Z&platformType=0`,
    )) as GetOrderHistoryDTO;
    expect(dto.fromAddress).toBe(`0x${'ab'.repeat(20)}`);
    expect(dto.recentDays).toBe(7);
  });
});

describe('GET orders/account/received-offer query fields', () => {
  it('caps the wallets and rejects hostile page / days / username', async () => {
    const many = Array.from({ length: 21 }, (_, i) => `userAddress=0x${`${i}`.padStart(40, '0')}`).join('&');
    await expect(run(GetAccountOrderReceiveDTO, many)).rejects.toBeInstanceOf(BadRequestException);
    for (const query of ['page=-1', 'recentDays=x', `username=${'x'.repeat(65)}`]) {
      await expect(run(GetAccountOrderReceiveDTO, query)).rejects.toBeInstanceOf(
        BadRequestException,
      );
    }
  });
});

describe('GET orders?offererUsername= for a name nobody has', () => {
  it('is an empty page, not a 500 (e2e 21: null account)', async () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { OrderService } = require('./order.service');
    const service = Object.assign(Object.create(OrderService.prototype), {
      logger: { debug: jest.fn(), log: jest.fn(), warn: jest.fn(), error: jest.fn() },
      accountRepository: { findOne: jest.fn(async () => null) },
      seaportOrderRepository: {
        findAll: jest.fn(async () => {
          throw new Error('must not query orders');
        }),
        count: jest.fn(),
      },
    });
    await expect(
      service.getOrder({ offererUsername: `x' OR '1'='1`, limit: 10, page: 1 }),
    ).resolves.toEqual({ orders: [], count: 0 });
  });
});
