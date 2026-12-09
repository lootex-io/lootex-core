import { OrderStateService } from './order-state.service';
import { isTransientError } from '@/common/utils/poller-retry';
import { atBlock } from './read-at';

declare const describe: any, it: any, expect: any, jest: any;

const serviceWith = (collaborators: Record<string, unknown>): any =>
  Object.assign(Object.create(OrderStateService.prototype), {
    logger: { warn: jest.fn(), error: jest.fn() },
    ...collaborators,
  });

// the two shapes ethers v5 gives a failed eth_call (taken from a real node)
const reverted = {
  code: 'CALL_EXCEPTION',
  data: '0xdf2d9b42',
};
const nodeFailed = {
  code: 'CALL_EXCEPTION',
  data: '0x',
  error: {
    body: '{"jsonrpc":"2.0","id":42,"error":{"code":-32000,"message":"rate limit exceeded"}}',
  },
};

describe('OrderStateService chain reads', () => {
  it('a token whose ownerOf reverts has no owner; a node that fails is an error', async () => {
    const failing = (error: unknown) =>
      serviceWith({
        // review 6 X2: the read is pinned to a session's block; review 10
        // T1: the owner read opens the session itself (a revert is valid
        // for the session's block)
        openReadSession: jest.fn().mockResolvedValue({
          block: 7,
          call: jest.fn().mockRejectedValue(Object.assign(new Error('x'), { cause: error })),
        }),
      });

    expect(
      await failing(reverted).getErc721OwnerOnChain(1868, '0xabc', '1', atBlock(1, 'test')),
    ).toBe('0x0000000000000000000000000000000000000000');
    // review 10 T1: the burn is valid for the session's head, never block 0
    expect(await failing(reverted).getErc721OwnerAt(1868, '0xabc', '1', atBlock(1, 'test'))).toEqual({
      value: '0x0000000000000000000000000000000000000000',
      block: 7,
    });
    await expect(
      failing(nodeFailed).getErc721OwnerOnChain(1868, '0xabc', '1', atBlock(1, 'test')),
    ).rejects.toThrow();
    await expect(
      failing(new Error('timeout')).getErc721OwnerOnChain(1868, '0xabc', '1', atBlock(1, 'test')),
    ).rejects.toThrow();
  });

  // decision 6 and S8: a cancel is recorded only as far as Seaport confirms it
  it('applyCancel follows what Seaport says, not the event', async () => {
    const status = (overrides: Record<string, unknown>) => ({
      isValidated: true,
      isCancelled: false,
      totalFilled: '0',
      totalSize: '0',
      ...overrides,
    });
    const order = { id: 'o', hash: '0x1', chainId: 1868, exchangeAddress: '0x2' };
    const run = async (chain: Record<string, unknown>) => {
      const service = serviceWith({
        getOrderStatusOnChain: jest.fn().mockResolvedValue(status(chain)),
        transition: jest.fn().mockResolvedValue([]),
        applyFill: jest.fn().mockResolvedValue({ isFullyFilled: true }),
      });
      return { state: await service.applyCancel(order), service };
    };

    const cancelled = await run({ isCancelled: true });
    expect(cancelled.state).toBe('cancelled');
    expect(cancelled.service.transition).toHaveBeenCalledWith(['o'], 'cancelled');

    const filledThenCancelled = await run({
      isCancelled: true,
      totalFilled: '2',
      totalSize: '2',
    });
    expect(filledThenCancelled.state).toBe('filled');
    expect(filledThenCancelled.service.transition).not.toHaveBeenCalled();
    expect(filledThenCancelled.service.applyFill).toHaveBeenCalled();

  });

  // R12 / G14: a cancel the node does not show yet must not be dropped (the
  // poller would move past it): it throws, as a transient error, and is retried
  it('applyCancel throws when Seaport does not report the cancel yet', async () => {
    const service = serviceWith({
      getOrderStatusOnChain: jest.fn().mockResolvedValue({
        isValidated: true,
        isCancelled: false,
        totalFilled: '0',
        totalSize: '0',
      }),
      transition: jest.fn().mockResolvedValue([]),
      applyFill: jest.fn(),
    });
    const order = { id: 'o', hash: '0x1', chainId: 1868, exchangeAddress: '0x2' };
    const outcome = await service.applyCancel(order).then(
      (value: unknown) => ({ value }),
      (error: unknown) => ({ error }),
    );
    expect(outcome).toHaveProperty('error');
    expect(isTransientError((outcome as any).error)).toBe(true);
    expect(service.transition).not.toHaveBeenCalled();
  });

  // G14: chain state is read from a node that has reached the log's block; a
  // node behind it is a transient error, not an answer
  it('a chain read for an event refuses a node that is behind the event', async () => {
    const provider = {
      getBlockNumber: jest.fn().mockResolvedValue(95),
      call: jest.fn(),
    };
    const service = serviceWith({
      rpcHandlerService: {
        createStaticJsonRpcProvider: () => provider,
        switchRpcIndex: jest.fn(),
      },
      observedBlock: async () => 0,
    });
    const outcome = await service
      .getOrderStatusOnChain(`0x${'11'.repeat(32)}`, 1868, `0x${'22'.repeat(20)}`, atBlock(100, 'test'))
      .then(
        (value: unknown) => ({ value }),
        (error: unknown) => ({ error }),
      );
    expect(outcome).toHaveProperty('error');
    expect(`${(outcome as any).error.message}`).toMatch(/behind/);
    expect(isTransientError((outcome as any).error)).toBe(true);
    expect(provider.call).not.toHaveBeenCalled();
  });
});
