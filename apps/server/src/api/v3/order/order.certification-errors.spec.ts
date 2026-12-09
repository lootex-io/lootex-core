/**
 * Review 4, U1: `POST orders/certification` put the caught exception into
 * `result.debug` and answered it with HTTP 200 (and `@Cacheable` kept that
 * answer for an hour). An order whose offerer has no wallet row looked the
 * account up by `id = ''` — Postgres refuses '' as a uuid, and the error with
 * its SQL text went to the client.
 *
 * Now: no account lookup without an account id; no `debug` field in the
 * answer; an unexpected error is thrown (global filter, not cached).
 */
import { ActiveChainConfig } from '@/common/utils/chain.config';
import { OrderService } from './order.service';

const order = {
  hash: `0x${'ab'.repeat(32)}`,
  exchangeAddress: `0x${'5e'.repeat(20)}`,
  chainId: `${ActiveChainConfig.id}`,
};

const storedOrder = {
  id: '00000000-0000-4000-8000-000000000001',
  offerer: `0x${'AA'.repeat(20)}`,
  SeaportOrderAssets: [
    { Asset: { AssetExtra: { block: 'normal', Collection: { block: 'normal' } } } },
  ],
};

/** what Postgres answers for `WHERE id = ''` on a uuid column */
const uuidError = () =>
  Object.assign(new Error('invalid input syntax for type uuid: ""'), {
    name: 'SequelizeDatabaseError',
    sql: 'SELECT "id", "username", "block" FROM "user_accounts" WHERE "id" = \'\';',
  });

const serviceWith = (opts: { wallet: { accountId: string } | null; failOrderLookup?: boolean }) => {
  const accountFindOne = jest.fn(async ({ where }: any) => {
    if (where.id === '') throw uuidError();
    return { id: where.id, username: 'maker', block: 'normal' };
  });
  const service = Object.assign(Object.create(OrderService.prototype), {
    logger: { debug: jest.fn(), log: jest.fn(), warn: jest.fn(), error: jest.fn() },
    seaportOrderRepository: {
      findOne: jest.fn(async ({ where }: any) => {
        if (opts.failOrderLookup) throw uuidError();
        return where.id ? storedOrder : { id: storedOrder.id };
      }),
    },
    walletRepository: { findOne: jest.fn(async () => opts.wallet) },
    accountRepository: { findOne: accountFindOne },
  }) as OrderService;
  return { service, accountFindOne };
};

describe('POST orders/certification: errors never become a response body (U1)', () => {
  it('an offerer without a wallet row: no account lookup, "not found", no error in the body', async () => {
    const { service, accountFindOne } = serviceWith({ wallet: null });
    const result = await service.getOrderCertification(order as any);
    expect(accountFindOne).not.toHaveBeenCalled();
    expect(result.isOrderFind).toBe(true);
    expect(result.isOffererFind).toBe(false);
    expect(result).not.toHaveProperty('debug');
    expect(JSON.stringify(result)).not.toMatch(/uuid|SELECT|Sequelize/i);
  });

  it('an offerer with a wallet row is found', async () => {
    const accountId = '00000000-0000-4000-8000-0000000000aa';
    const { service, accountFindOne } = serviceWith({ wallet: { accountId } });
    const result = await service.getOrderCertification(order as any);
    expect(accountFindOne).toHaveBeenCalledTimes(1);
    expect(result.isOffererFind).toBe(true);
    expect(result.offererWalletAddress).toBe(storedOrder.offerer.toLowerCase());
    expect(result).not.toHaveProperty('debug');
  });

  it('an unexpected error is thrown (global filter answers it; nothing is cached), not returned', async () => {
    const { service } = serviceWith({ wallet: null, failOrderLookup: true });
    await expect(service.getOrderCertification(order as any)).rejects.toThrow(/uuid/);
  });

  it('an order the server does not have is answered without a debug field', async () => {
    const service = Object.assign(Object.create(OrderService.prototype), {
      logger: { debug: jest.fn(), warn: jest.fn(), error: jest.fn() },
      seaportOrderRepository: { findAll: jest.fn(async () => []), findOne: jest.fn(async () => null) },
    }) as OrderService;
    const [answer] = await service.getOrdersCertification([order] as any);
    expect((answer as any).certification.isOrderFind).toBe(false);
    expect((answer as any).certification).not.toHaveProperty('debug');
  });
});
