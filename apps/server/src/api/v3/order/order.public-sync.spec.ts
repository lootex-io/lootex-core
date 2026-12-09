/**
 * `PUT orders/sync/:chainId/:txHash` is public: anybody can hand any hash to it.
 *   R8   an unknown hash must be answered at once (404), not waited for forever
 *   R17  it must not write the caller's IP / a block height into history rows
 *   G15  a transaction with fewer than EVENT_POLLER_CONFIRMATIONS confirmations
 *        is not applied yet (the pollers would not have applied it either)
 */
import { HttpException } from '@nestjs/common';
import { ActiveChainConfig } from '@/common/utils/chain.config';
import { OrderService } from './order.service';

const TX = `0x${'ab'.repeat(32)}`;
const never = () => new Promise(() => undefined);

const serviceWith = (collaborators: Record<string, unknown>): OrderService =>
  Object.assign(Object.create(OrderService.prototype), {
    logger: { debug: jest.fn(), log: jest.fn(), warn: jest.fn(), error: jest.fn() },
    logService: { log: jest.fn() },
    ...collaborators,
  });

const gateway = (receipt: unknown, head: number) => ({
  waitForTransaction: jest.fn(never),
  getConfirmsToWaitBlock: jest.fn(() => 2),
  getTransaction: jest.fn(async () => (receipt ? { data: '0x1234', blockNumber: 100 } : null)),
  getTransactionReceipt: jest.fn(async () => receipt),
  getBlock: jest.fn(async () => ({ number: head, timestamp: 1 })),
});

const statusOf = async (p: Promise<unknown>) => {
  try {
    await p;
    return 200;
  } catch (e) {
    return e instanceof HttpException ? e.getStatus() : -1;
  }
};

describe('public tx sync (PUT orders/sync/:chainId/:txHash)', () => {
  const chainId = `${ActiveChainConfig.id}` as any;
  const saved = process.env.EVENT_POLLER_CONFIRMATIONS;
  afterEach(() => {
    process.env.EVENT_POLLER_CONFIRMATIONS = saved;
  });

  it('R8: answers an unknown transaction hash with 404 at once', async () => {
    const service = serviceWith({ gatewayService: gateway(null, 200) });
    const status = await Promise.race([
      statusOf(service.syncSeaportOrderByTxHash(chainId, TX, {} as any)),
      new Promise((resolve) => setTimeout(() => resolve('still waiting after 1s'), 1000)),
    ]);
    expect(status).toBe(404);
  });

  it('R8: rejects a malformed hash with 400', async () => {
    const service = serviceWith({ gatewayService: gateway(null, 200) });
    expect(await statusOf(service.syncSeaportOrderByTxHash(chainId, 'nope', {} as any))).toBe(400);
  });

  it('R17: does not write the caller ip or a block height into history rows', async () => {
    const seaportOrderHistoryRepository = { update: jest.fn(async () => [1]) };
    const service = serviceWith({
      gatewayService: gateway({ blockNumber: 100, blockHash: '0x1', logs: [] }, 200),
      seaportOrderHistoryRepository,
    });
    await service.syncSeaportOrderByTxHash(chainId, TX, { ip: '6.6.6.6' } as any);
    expect(seaportOrderHistoryRepository.update).not.toHaveBeenCalled();
  });

  it('G15: a transaction with fewer confirmations than the pollers wait for is not applied yet', async () => {
    process.env.EVENT_POLLER_CONFIRMATIONS = '5';
    const log = { topics: ['0xdead'], address: '0x1', data: '0x', logIndex: 0 };
    const gw = gateway({ blockNumber: 100, blockHash: '0x1', logs: [log] }, 102);
    const service = serviceWith({
      gatewayService: gw,
      seaportOrderHistoryRepository: { update: jest.fn(async () => [0]) },
    });
    const result = await Promise.race([
      service.syncSeaportOrderByTxHash(chainId, TX, {} as any),
      new Promise((resolve) => setTimeout(() => resolve('still waiting after 1s'), 1000)),
    ]);
    expect(result).toEqual({ status: 'unconfirmed', confirmations: 2, required: 5 });
  });

  it('G15: with enough confirmations the logs are read (and nothing waits)', async () => {
    process.env.EVENT_POLLER_CONFIRMATIONS = '1';
    const log = { topics: ['0xdead'], address: '0x1', data: '0x', logIndex: 0 };
    const gw = gateway({ blockNumber: 100, blockHash: '0x1', logs: [log] }, 101);
    const service = serviceWith({
      gatewayService: gw,
      seaportOrderHistoryRepository: { update: jest.fn(async () => [0]) },
    });
    const result = await Promise.race([
      service.syncSeaportOrderByTxHash(chainId, TX, {} as any),
      new Promise((resolve) => setTimeout(() => resolve('still waiting after 1s'), 1000)),
    ]);
    // a log that is no event of the configured Seaport is not looked at (T5,
    // review 3): nothing applied, nothing to report
    expect(result).toEqual([]);
    expect(gw.waitForTransaction).not.toHaveBeenCalled();
  });
});
