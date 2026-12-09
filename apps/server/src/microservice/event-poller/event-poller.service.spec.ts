import { EventPollerService } from './event-poller.service';

declare const describe: any, it: any, expect: any, jest: any, beforeAll: any, afterAll: any;

const A = '0x00000000000000000000000000000000000000aa';
const B = '0x00000000000000000000000000000000000000bb';

const log = (address: string, blockNumber: number, logIndex = 0) => ({
  address,
  blockNumber,
  logIndex,
  blockHash: `0x${'11'.repeat(32)}`,
  transactionHash: `0x${blockNumber.toString(16).padStart(64, '0')}`,
  transactionIndex: 0,
  topics: [],
  data: '0x',
});

/** An EventPollerService with every collaborator faked. */
const poller = (options: {
  lastPolled: number;
  head: number;
  getLogs: (filter: { address: string; fromBlock: number; toBlock: number }) => Promise<unknown[]>;
}) => {
  const saved: number[] = [];
  const handled: string[] = [];
  const requeuedCalls: number[] = [];
  const service = Object.assign(Object.create(EventPollerService.prototype), {
    logger: { debug: jest.fn(), log: jest.fn(), warn: jest.fn(), error: jest.fn() },
    running: new Set<number>(),
    eventFilter: { topics: [[]] },
    configService: { get: () => undefined },
    pollerProgressRepository: {
      findOne: async () => ({ lastPolledBlock: options.lastPolled }),
      update: async (values: { lastPolledBlock: number }) => {
        saved.push(values.lastPolledBlock);
        return [1];
      },
    },
    eventPollerDao: {
      getLatestBlockNumber: async () => options.head,
      // poller_range_read with no first read pending (T12: range-finality.spec.ts)
      rangeReads: () => ({
        record: async () => undefined,
        pending: async () => [],
        finalize: async () => undefined,
        forgetFrom: async () => undefined,
      }),
    },
    rpcHandlerService: { switchRpcIndex: jest.fn(), incrCounter: jest.fn() },
    pollerDeadLetterDao: {
      requeued: async (_poller: string, _chainId: number, upToBlock: number) => {
        requeuedCalls.push(upToBlock);
        return [];
      },
      storeFor: () => ({
        find: async () => new Map(),
        recordFailure: async () => ({ attempts: 1, status: 'retrying', id: '1' }),
        resolve: async () => undefined,
      }),
    },
  });
  service.eventProvider = () => ({ getLogs: options.getLogs, getBlock: jest.fn() });
  // S11: the logs are read in one JSON-RPC batch with the header of toBlock;
  // this node has every block, and answers eth_getLogs with options.getLogs
  service.logSource = () => async (calls: { method: string; params: any[] }[]) =>
    Promise.all(
      calls.map(async ({ method, params }) => {
        if (method === 'eth_getBlockByNumber') {
          return { result: { number: params[0], hash: `0x${'11'.repeat(32)}` } };
        }
        try {
          const f = params[0];
          const logs = await options.getLogs({
            address: f.address,
            fromBlock: Number(f.fromBlock),
            toBlock: Number(f.toBlock),
          });
          return { result: logs };
        } catch (err) {
          return { error: { code: -32000, message: err.message } };
        }
      }),
    );
  service.handleEvent = async (_chainId: number, event: { address: string; blockNumber: number }) => {
    handled.push(`${event.address}@${event.blockNumber}`);
  };
  return { service, saved, handled, requeuedCalls };
};

describe('Seaport event poller with several Seaport addresses (G17)', () => {
  // the head is used as is (EVENT_POLLER_CONFIRMATIONS defaults to 5 since S11)
  const confirmations = process.env.EVENT_POLLER_CONFIRMATIONS;
  beforeAll(() => {
    process.env.EVENT_POLLER_CONFIRMATIONS = '0';
  });
  afterAll(() => {
    process.env.EVENT_POLLER_CONFIRMATIONS = confirmations;
  });

  it('reads every address for the same range and moves the one progress row once', async () => {
    const asked: string[] = [];
    const { service, saved, handled } = poller({
      lastPolled: 100,
      head: 110,
      getLogs: async ({ address, fromBlock, toBlock }) => {
        asked.push(`${address}:${fromBlock}-${toBlock}`);
        return address === A ? [log(A, 105, 3)] : [log(B, 103), log(B, 105, 1)];
      },
    });

    expect(await service.evmPoll(1868, [A, B], 100)).toBe(true);

    expect(asked).toEqual([`${A}:101-110`, `${B}:101-110`]);
    // chain order across both contracts
    expect(handled).toEqual([`${B}@103`, `${B}@105`, `${A}@105`]);
    expect(saved).toEqual([110]);
  });

  it('an RPC error on one address moves nothing and holds up nobody', async () => {
    const { service, saved, handled } = poller({
      lastPolled: 100,
      head: 110,
      getLogs: async ({ address }) => {
        if (address === B) throw new Error('header not found');
        return [log(A, 105)];
      },
    });

    // resolves (no task waits for another one for good) without progress
    expect(await service.evmPoll(1868, [A, B], 100)).toBe(false);
    expect(saved).toEqual([]);
    expect(handled).toEqual([]);
  });

  it('re-queued dead letters are tried while the poller is caught up with the head', async () => {
    const { service, requeuedCalls } = poller({
      lastPolled: 100,
      head: 100,
      getLogs: async () => [],
    });

    expect(await service.evmPoll(1868, [A], 100)).toBe(true);
    expect(requeuedCalls).toEqual([100]);
  });
});
