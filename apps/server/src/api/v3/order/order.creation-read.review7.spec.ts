import { OrderService } from './order.service';
import { ChainFacts } from '@/core/order-state/order-state';
import { TransientError } from '@/common/utils/poller-retry';

declare const describe: any, it: any, expect: any, jest: any;

/**
 * Review 7 Y3 / Y4: POST orders derives the order's state from ONE read
 * session before storing it; a refusal or an `unfunded` verdict is confirmed
 * once at a newer block when a node has one (the maker's own approval /
 * purchase may be newer than the block the first head came from behind a
 * load-balanced endpoint), never at an older one.
 */
const OFFERER = '0x00000000000000000000000000000000000000b1';
const order: any = {
  hash: `0x${'cd'.repeat(32)}`,
  chainId: 1868,
  offerer: OFFERER,
  exchangeAddress: '0x0000000000000068f116a894984e2db1123eb395',
  conduitKey: `0x${'0'.repeat(64)}`,
  counter: '0',
  endTime: 4_000_000_000,
  offer: [{ itemType: 1, token: '0x' + 'e'.repeat(40), identifierOrCriteria: '0', startAmount: '100' }],
  consideration: [{ itemType: 2, token: '0x' + 'f'.repeat(40), identifierOrCriteria: '7', startAmount: '1' }],
};
const factsWith = (approved: boolean): ChainFacts => ({
  status: { isValidated: false, isCancelled: false, totalFilled: '0', totalSize: '0' },
  counter: '0',
  now: 1_000,
  offerItems: [{ itemType: 1, startAmount: '100', balance: '500', approved }],
});

const serviceWith = (sessions: (() => Promise<{ block: number }>)[], factsAt: (block: number) => ChainFacts) => {
  const openReadSession = jest.fn();
  for (const next of sessions) openReadSession.mockImplementationOnce(next);
  const service: any = Object.assign(Object.create(OrderService.prototype), {
    logger: { warn: jest.fn(), debug: jest.fn(), log: jest.fn() },
    orderStateService: {
      openReadSession,
      readChainIn: jest.fn(async (_draft: unknown, session: { block: number }) => factsAt(session.block)),
    },
  });
  return { service, openReadSession };
};
const session = (block: number) => async () => ({ block, blockTimestamp: async () => 1_000_000 + block });

describe('POST orders: the creation-time read (review 7 Y3 / Y4)', () => {
  it('one session when the read says active (no second read)', async () => {
    const { service, openReadSession } = serviceWith([session(100)], () => factsWith(true));
    const read = await service.readChainForCreation(order);
    expect(read.block).toBe(100);
    expect(openReadSession).toHaveBeenCalledTimes(1);
  });

  it('"unfunded" from a backend a block behind is confirmed at a newer block: active there', async () => {
    // the approval is in block 100; the first head came from a backend at 99
    const { service, openReadSession } = serviceWith([session(99), session(100)], (block) => factsWith(block >= 100));
    const read = await service.readChainForCreation(order);
    expect(read.block).toBe(100);
    expect(read.facts.offerItems[0].approved).toBe(true);
    // the confirmation asked for a block NEWER than the first read
    expect(openReadSession.mock.calls[1][1]).toMatchObject({ atLeastBlock: 100 });
  });

  it('no newer block on any node (a healthy node at the head): the first verdict stands', async () => {
    const { service } = serviceWith(
      [session(100), async () => { throw new TransientError('RPC node is behind'); }],
      () => factsWith(false),
    );
    const read = await service.readChainForCreation(order);
    expect(read.block).toBe(100);
    expect(read.facts.offerItems[0].approved).toBe(false);
  });

  it('the first read failing is 503 (nothing stored)', async () => {
    const { service } = serviceWith([async () => { throw new TransientError('RPC node is behind'); }], () => factsWith(true));
    await expect(service.readChainForCreation(order)).rejects.toMatchObject({ status: 503 });
  });
});
