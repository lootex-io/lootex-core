/**
 * Review 8 Z6: POST orders/bulk amplified the creation-time read. Each order
 * opened its own read session, and each refused / unfunded one waited for its
 * own confirmation at a newer block (~1 s each, sequentially): 50 unfunded
 * offers from a throwaway wallet = a 40-50 s request, 500-700 RPC calls, 50
 * `unfunded` rows and 50 OFFER activity rows, repeatable at the strict limit.
 * Now: one read session and at most one newer-block confirmation per
 * request, a stated RPC bound (creationRpcBound; e2e 33 measures it through
 * the rpc-proxy), at most MAX_OPEN_UNFUNDED_PER_MAKER open unfunded orders
 * per maker, and no activity row for an order stored unfunded.
 */
import { OrderService, MAX_OPEN_UNFUNDED_PER_MAKER, creationRpcBound } from './order.service';
import { OrderState } from '@/core/order-state/order-state';
import { MAX_BULK_ORDERS } from '@/core/order-shape/order-shape';
import { TransientError } from '@/common/utils/poller-retry';

declare const describe: any, it: any, expect: any, jest: any;

const OFFERER = '0x00000000000000000000000000000000000000b1';
const offer = (n: number): any => ({
  hash: `0x${n.toString(16).padStart(64, '0')}`,
  chainId: 1868,
  offerer: OFFERER,
  exchangeAddress: '0x0000000000000068f116a894984e2db1123eb395',
  conduitKey: `0x${'0'.repeat(64)}`,
  counter: '0',
  endTime: 4_000_000_000,
  offer: [{ itemType: 1, token: '0x' + 'e'.repeat(40), identifierOrCriteria: '0', startAmount: '100' }],
  consideration: [{ itemType: 2, token: '0x' + 'f'.repeat(40), identifierOrCriteria: `${n}`, startAmount: '1' }],
});
const unfundedFacts = {
  status: { isValidated: false, isCancelled: false, totalFilled: '0', totalSize: '0' },
  counter: '0',
  now: 1_000,
  offerItems: [{ itemType: 1, startAmount: '100', balance: '0', approved: true }],
};

const serviceWith = (collaborators: Record<string, unknown>): any =>
  Object.assign(Object.create(OrderService.prototype), {
    logger: { warn: jest.fn(), debug: jest.fn(), log: jest.fn(), error: jest.fn() },
    ...collaborators,
  });

describe('Z6: POST orders/bulk is bounded', () => {
  it('one read session and one newer-block confirmation for the whole request', async () => {
    let block = 100;
    const openReadSession = jest.fn(async () => {
      const at = block++;
      return { block: at, blockTimestamp: async () => 1_000_000 + at };
    });
    const readChainIn = jest.fn(async () => unfundedFacts);
    const service = serviceWith({ orderStateService: { openReadSession, readChainIn } });
    const request = {};
    for (let n = 1; n <= MAX_BULK_ORDERS; n++) {
      await service.readChainForCreation(offer(n), request);
    }
    // as found: 2 sessions per unfunded order (100 for the request)
    expect(openReadSession).toHaveBeenCalledTimes(2);
    expect(openReadSession.mock.calls[1][1]).toMatchObject({ atLeastBlock: 101, strict: true });
    expect(readChainIn).toHaveBeenCalledTimes(2 * MAX_BULK_ORDERS);
  });

  it('no node has a newer block: tried once per request, the first reads stand', async () => {
    const openReadSession = jest
      .fn()
      .mockResolvedValueOnce({ block: 100, blockTimestamp: async () => 1 })
      .mockRejectedValue(new TransientError('RPC node is behind'));
    const service = serviceWith({ orderStateService: { openReadSession, readChainIn: async () => unfundedFacts } });
    const request = {};
    for (let n = 1; n <= 5; n++) {
      expect((await service.readChainForCreation(offer(n), request)).block).toBe(100);
    }
    expect(openReadSession).toHaveBeenCalledTimes(2);
  });

  it('the stated RPC bound of a full bulk request', () => {
    // 2 x (4 + 4) + 50 x 2 x 4 x 4 + 50 x 8 + 1 = 2017; as found a bulk of
    // 50 unfunded offers had no bound (each order: up to 2 sessions of
    // 4 head attempts, 4 calls x 4 attempts, a 4-attempt block header)
    expect(creationRpcBound(MAX_BULK_ORDERS)).toBe(2017);
  });

  it(`at most ${MAX_OPEN_UNFUNDED_PER_MAKER} open unfunded orders per maker, counting the request`, async () => {
    const countOpenUnfundedOf = jest.fn(async () => MAX_OPEN_UNFUNDED_PER_MAKER - 2);
    const service = serviceWith({ orderStateService: { countOpenUnfundedOf } });
    const checked = (state: OrderState, n: number) => ({ order: offer(n), state });
    // two more fit
    await expect(
      service.assertUnfundedCap([checked(OrderState.UNFUNDED, 1), checked(OrderState.UNFUNDED, 2), checked(OrderState.ACTIVE, 3)]),
    ).resolves.toBeUndefined();
    // three do not: 400, nothing stored (createOrders checks before the transaction)
    await expect(
      service.assertUnfundedCap([1, 2, 3].map((n) => checked(OrderState.UNFUNDED, n))),
    ).rejects.toMatchObject({ status: 400 });
    expect(countOpenUnfundedOf).toHaveBeenCalledWith(OFFERER);
  });

  it('createOrders applies the cap before the transaction', async () => {
    const transaction = jest.fn();
    const service = serviceWith({
      sequelizeInstance: { transaction },
      orderStateService: { countOpenUnfundedOf: async () => MAX_OPEN_UNFUNDED_PER_MAKER },
    });
    jest
      .spyOn(service, 'checkOrderBeforeStoring')
      .mockImplementation(async (o: any) => ({ order: o, state: OrderState.UNFUNDED }));
    await expect(service.createOrders([offer(1)])).rejects.toMatchObject({ status: 400 });
    expect(transaction).not.toHaveBeenCalled();
  });
});
