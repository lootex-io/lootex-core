/**
 * Review 3:
 *   T4  an accepted ERC-1155 offer took the event's `recipient` (who was
 *       paid) for the seller: only ERC-721 Transfer logs were searched.
 *   T5  `PUT orders/sync/:chainId/:txHash` (public) worked through every log
 *       of any transaction, all at once: an airdrop's hash meant one
 *       ownership sync (chain reads, DB writes) per transfer.
 *   T11 it applied Seaport events without `atLeastBlock` (a lagging node
 *       could answer from before the transaction), and read ERC-1155 amounts
 *       by slicing log data.
 * The chain is a recorded receipt (logs encoded with the event ABIs).
 */
import { ethers } from 'ethers';
import { ActiveChainConfig } from '@/common/utils/chain.config';
import { SEAPORT_ABI } from '@/microservice/event-poller/constants';
import { Category } from './order.interface';
import { OrderService, SYNC_TX_CONCURRENCY, SYNC_TX_MAX_SEAPORT_EVENTS } from './order.service';
import { decodeNftTransfers } from './nft-transfer-logs';

const TX = `0x${'ab'.repeat(32)}`;
const SEAPORT = '0x0000000000000000000000000000000000005ea7';
const NFT1155 = '0x1155000000000000000000000000000000001155';
const NFT721 = '0x0721000000000000000000000000000000000721';
const WETH = '0x4200000000000000000000000000000000000006';
const SELLER = '0x1111111111111111111111111111111111111111';
const BIDDER = '0x2222222222222222222222222222222222222222';
const PAID_TO = '0x3333333333333333333333333333333333333333';

const events = new ethers.utils.Interface([
  'event Transfer(address indexed from, address indexed to, uint256 indexed tokenId)',
  'event TransferSingle(address indexed operator, address indexed from, address indexed to, uint256 id, uint256 value)',
  'event TransferBatch(address indexed operator, address indexed from, address indexed to, uint256[] ids, uint256[] values)',
]);
const erc20 = new ethers.utils.Interface([
  'event Transfer(address indexed from, address indexed to, uint256 value)',
]);
const seaport = new ethers.utils.Interface(SEAPORT_ABI);

let logIndex = 0;
const log = (address: string, encoded: { topics: string[]; data: string }) => ({
  address,
  ...encoded,
  logIndex: logIndex++,
});
const transferSingle = (from: string, to: string, id: number, value: number, contract = NFT1155) =>
  log(contract, events.encodeEventLog(events.getEvent('TransferSingle'), [SEAPORT, from, to, id, value]));
const transferBatch = (from: string, to: string, ids: number[], values: number[]) =>
  log(NFT1155, events.encodeEventLog(events.getEvent('TransferBatch'), [SEAPORT, from, to, ids, values]));
const transfer721 = (from: string, to: string, id: number) =>
  log(NFT721, events.encodeEventLog(events.getEvent('Transfer'), [from, to, id]));
const transfer20 = (from: string, to: string, value: number) =>
  log(WETH, erc20.encodeEventLog(erc20.getEvent('Transfer'), [from, to, value]));
const orderCancelled = (n: number) =>
  log(
    SEAPORT,
    seaport.encodeEventLog(seaport.getEvent('OrderCancelled'), [
      ethers.utils.hexZeroPad(ethers.utils.hexlify(n + 1), 32),
      SELLER,
      ethers.constants.AddressZero,
    ]),
  );
const orderFulfilled = () =>
  log(
    SEAPORT,
    seaport.encodeEventLog(seaport.getEvent('OrderFulfilled'), [
      `0x${'0f'.repeat(32)}`,
      BIDDER,
      ethers.constants.AddressZero,
      PAID_TO,
      [[1, WETH, 0, 1000]],
      [[3, NFT1155, 7, 1, BIDDER]],
    ]),
  );

/** counts every chain read the service makes and every ownership sync */
const counting = () => {
  const calls: string[] = [];
  const count =
    (name: string, answer: (...args: any[]) => any = () => undefined) =>
    jest.fn(async (...args: any[]) => {
      calls.push(name);
      return answer(...args);
    });
  return { calls, count };
};

const serviceWith = (collaborators: Record<string, unknown>): any =>
  Object.assign(Object.create(OrderService.prototype), {
    logger: { debug: jest.fn(), log: jest.fn(), warn: jest.fn(), error: jest.fn() },
    logService: { log: jest.fn() },
    ...collaborators,
  });

describe('T5 / T11: PUT orders/sync/:chainId/:txHash does bounded work', () => {
  const chainId = `${ActiveChainConfig.id}` as any;
  const saved = process.env.EVENT_POLLER_CONFIRMATIONS;
  const configured = ActiveChainConfig.contracts.seaport;
  beforeAll(() => {
    process.env.EVENT_POLLER_CONFIRMATIONS = '0';
    configured.push(SEAPORT);
  });
  afterAll(() => {
    process.env.EVENT_POLLER_CONFIRMATIONS = saved;
    configured.splice(configured.indexOf(SEAPORT), 1);
  });

  const syncWith = (logs: any[]) => {
    const { calls, count } = counting();
    const receipt = { blockNumber: 100, blockHash: '0xb1', from: SELLER, logs };
    const service = serviceWith({
      gatewayService: {
        getTransactionReceipt: count('rpc getTransactionReceipt', () => receipt),
        getTransaction: count('rpc getTransaction', () => ({ data: '0x1234' })),
        getBlock: count('rpc getBlock', () => ({ number: 200, timestamp: 1 })),
        nativeGetOwnerOf: count('rpc ownerOf'),
        nativeGetBalanceOf: count('rpc balanceOf'),
      },
      assetService: { transferAssetOwnershipOnchain: count('ownership sync', () => true) },
      assetDao: { syncOwnershipFromChain: count('ownership sync', () => true) },
      currencyService: { getSymbolPrice: count('price lookup', () => ({ price: '1' })) },
      seaportOrderHistoryRepository: { update: jest.fn(async () => [0]) },
    });
    return { service, calls, receipt };
  };

  it(`an airdrop of 300 ERC-1155 transfers costs no ownership sync and at most 3 chain reads`, async () => {
    const logs = Array.from({ length: 300 }, (_, i) =>
      transferSingle(ethers.constants.AddressZero, `0x${(i + 1).toString(16).padStart(40, '0')}`, 1000 + i, 1),
    );
    const { service, calls } = syncWith(logs);
    await service.syncSeaportOrderByTxHash(chainId, TX, {});
    expect(calls.filter((c) => c === 'ownership sync')).toHaveLength(0);
    expect(calls.filter((c) => c.startsWith('rpc')).length).toBeLessThanOrEqual(3);
  });

  it(`at most ${SYNC_TX_MAX_SEAPORT_EVENTS} Seaport events per request, ${SYNC_TX_CONCURRENCY} at a time`, async () => {
    const logs = Array.from({ length: 40 }, (_, i) => orderCancelled(i));
    const { service } = syncWith(logs);
    let running = 0;
    let most = 0;
    service.handleOrderCancelledEvent = jest.fn(async () => {
      running += 1;
      most = Math.max(most, running);
      await new Promise((resolve) => setTimeout(resolve, 5));
      running -= 1;
    });
    const answer = await service.syncSeaportOrderByTxHash(chainId, TX, {});
    expect(service.handleOrderCancelledEvent).toHaveBeenCalledTimes(SYNC_TX_MAX_SEAPORT_EVENTS);
    expect(most).toBeLessThanOrEqual(SYNC_TX_CONCURRENCY);
    expect(JSON.stringify(answer)).toMatch(/24 more Seaport event/);
  });

  it('T11: Seaport events are applied as of the transaction block', async () => {
    const fill = orderFulfilled();
    const cancel = orderCancelled(1);
    const { service } = syncWith([transferSingle(SELLER, BIDDER, 7, 1), fill, cancel]);
    service.handleOrderFulfilledEvent = jest.fn(async () => []);
    service.handleOrderCancelledEvent = jest.fn(async () => undefined);
    await service.syncSeaportOrderByTxHash(chainId, TX, {});
    expect(service.handleOrderFulfilledEvent.mock.calls[0][8]).toBe(100);
    expect(service.handleOrderCancelledEvent.mock.calls[0][7]).toBe(100);
  });

  // review 8 Z10 (W2 handoff H5): PUT orders/sync is a sync decision: its
  // reads are never lowered by the progress-ahead clamp (read-at `strictly`)
  it('Z10: PUT orders/sync applies its events strictly (never the progress-ahead clamp)', async () => {
    const { service } = syncWith([transferSingle(SELLER, BIDDER, 7, 1), orderFulfilled(), orderCancelled(1)]);
    service.handleOrderFulfilledEvent = jest.fn(async () => []);
    service.handleOrderCancelledEvent = jest.fn(async () => undefined);
    await service.syncSeaportOrderByTxHash(chainId, TX, {});
    expect(service.handleOrderFulfilledEvent.mock.calls[0][10]).toBe(true);
    expect(service.handleOrderCancelledEvent.mock.calls[0][8]).toBe(true);
  });

  it('Z10: a strict cancel reaches applyCancel strict; the poller (no flag) does not', async () => {
    const applyCancel = jest.fn(async () => 'active');
    const service = serviceWith({
      seaportOrderRepository: { findOne: jest.fn(async () => ({ id: 'o1', hash: '0x01', chainId: 1868, exchangeAddress: SEAPORT })) },
      orderStateService: { applyCancel },
    });
    const cancelled = { orderHash: '0x01', offerer: SELLER, zone: ethers.constants.AddressZero };
    await service.handleOrderCancelledEvent(TX, new Date(), cancelled, 1868, 0, undefined, undefined, 100, true);
    await service.handleOrderCancelledEvent(TX, new Date(), cancelled, 1868, 0, undefined, undefined, 100);
    expect((applyCancel.mock.calls as any[])[0][1]).toEqual({ atLeastBlock: 100, strict: true });
    expect((applyCancel.mock.calls as any[])[1][1]).toEqual({ atLeastBlock: 100, strict: false });
  });

  it('reports the NFT transfers of the fills it applied (the client reads the token ids)', async () => {
    const { service } = syncWith([transferSingle(SELLER, BIDDER, 7, 1), transferSingle(SELLER, PAID_TO, 8, 1), orderFulfilled()]);
    service.handleOrderFulfilledEvent = jest.fn(async () => [
      { contractAddress: NFT1155, tokenId: '7', fromAddress: SELLER, toAddress: BIDDER },
    ]);
    const answer: string[] = await service.syncSeaportOrderByTxHash(chainId, TX, {});
    const transfers = answer.filter((line) => line.includes(':transfer]'));
    expect(transfers).toHaveLength(1);
    expect(transfers[0]).toMatch(/^\[ERC1155:transfer\] .* tokenId: 7$/);
  });
});

describe('T4: the seller of an accepted ERC-1155 offer comes from the transfer to the bidder', () => {
  const fulfilment = {
    orderHash: `0x${'0f'.repeat(32)}`,
    offerer: BIDDER,
    zone: ethers.constants.AddressZero,
    // the fulfiller had the payment sent elsewhere
    recipient: PAID_TO,
    offer: [{ itemType: 1, token: WETH, identifier: ethers.BigNumber.from(0), amount: ethers.BigNumber.from(1000) }],
    consideration: [
      {
        itemType: 3,
        token: NFT1155,
        identifier: ethers.BigNumber.from(7),
        amount: ethers.BigNumber.from(2),
        recipient: BIDDER,
      },
    ],
  } as any;

  const run = async (logs: any[]) => {
    const receipt = { blockNumber: 100, blockHash: '0xb1', from: SELLER, logs };
    const syncs: any[] = [];
    const record = jest.fn(async (param: any, option?: any) => {
      syncs.push({ ...param, atLeastBlock: option?.atLeastBlock });
      return true;
    });
    let histories: any[] = [];
    const service = serviceWith({
      seaportOrderRepository: {
        findOne: jest.fn(async () => ({
          id: 'o1',
          hash: fulfilment.orderHash,
          chainId: ActiveChainConfig.id,
          exchangeAddress: SEAPORT,
          category: Category.OFFER,
        })),
      },
      currencyRepository: { findOne: jest.fn(async () => ({ symbol: 'WETH', decimals: 18 })) },
      currencyService: { getSymbolPrice: jest.fn(async () => ({ price: '1' })) },
      gatewayService: { getTransactionReceipt: jest.fn(async () => receipt) },
      orderStateService: {
        getOrderStatusOnChain: jest.fn(async () => ({})),
        applyFill: jest.fn(async (_o: unknown, _s: unknown, h: any[]) => {
          histories = h;
          return { isFullyFilled: true };
        }),
      },
      assetService: { transferAssetOwnershipOnchain: record },
      assetDao: { syncOwnershipFromChain: record },
    });
    await service.handleOrderFulfilledEvent(
      TX,
      SEAPORT,
      fulfilment,
      ActiveChainConfig.id,
      new Date(),
      3,
      null,
      null,
      100,
    );
    return { histories, syncs };
  };

  it('TransferSingle: seller in the sale row and in the balance re-read, as of the event block', async () => {
    const { histories, syncs } = await run([
      transfer20(BIDDER, PAID_TO, 1000),
      transferSingle(SELLER, BIDDER, 7, 2),
    ]);
    expect(histories.map((h) => [h.fromAddress, h.toAddress])).toEqual([[SELLER, BIDDER]]);
    // read from a transfer: not inferred (decision (d), review 4)
    expect(histories.map((h) => h.sellerInferred)).toEqual([false]);
    expect(syncs).toEqual([
      expect.objectContaining({ fromAddress: SELLER, toAddress: BIDDER, tokenId: '7', atLeastBlock: 100 }),
    ]);
  });

  it('TransferBatch: the same', async () => {
    const { histories, syncs } = await run([transferBatch(SELLER, BIDDER, [5, 7], [1, 2])]);
    expect(histories.map((h) => h.fromAddress)).toEqual([SELLER]);
    expect(syncs.map((s) => s.fromAddress)).toEqual([SELLER]);
  });

  it('a transfer of the same token to someone else, or of another token, is not the sale', async () => {
    const { histories } = await run([
      transferSingle(PAID_TO, PAID_TO, 7, 2),
      transferSingle(PAID_TO, BIDDER, 8, 2),
      transferSingle(SELLER, BIDDER, 7, 2),
    ]);
    expect(histories.map((h) => h.fromAddress)).toEqual([SELLER]);
  });

  it('never the payment recipient, even when no NFT event can be decoded', async () => {
    const { histories } = await run([transfer20(BIDDER, PAID_TO, 1000)]);
    expect(histories[0].fromAddress).not.toBe(PAID_TO);
    expect(histories[0].fromAddress).toBe(SELLER); // the transaction sender
    // decision (d), review 4: the row says the seller was inferred
    expect(histories[0].sellerInferred).toBe(true);
  });
});

describe('T11: NFT transfer logs are decoded with the event ABIs', () => {
  it('ERC-1155 amounts with hex digits a-f', () => {
    expect(decodeNftTransfers(transferSingle(SELLER, BIDDER, 0xabc, 0xfa))).toEqual([
      expect.objectContaining({ standard: 'ERC1155', tokenId: `${0xabc}`, amount: '250', from: SELLER, to: BIDDER }),
    ]);
  });

  it('a batch is one transfer per id', () => {
    expect(
      decodeNftTransfers(transferBatch(SELLER, BIDDER, [1, 0xff], [0xa, 0xb])).map((t) => [t.tokenId, t.amount]),
    ).toEqual([
      ['1', '10'],
      ['255', '11'],
    ]);
  });

  it('an ERC-20 Transfer (same topic0, three topics) is not an NFT transfer; an ERC-721 one is', () => {
    expect(decodeNftTransfers(transfer20(SELLER, BIDDER, 5))).toEqual([]);
    expect(decodeNftTransfers(transfer721(SELLER, BIDDER, 9))).toEqual([
      expect.objectContaining({ standard: 'ERC721', tokenId: '9', amount: '1' }),
    ]);
  });

  it('a log that only carries the topic is ignored', () => {
    const forged = { ...transferSingle(SELLER, BIDDER, 1, 1), data: '0x1234' };
    expect(decodeNftTransfers(forged)).toEqual([]);
  });
});
