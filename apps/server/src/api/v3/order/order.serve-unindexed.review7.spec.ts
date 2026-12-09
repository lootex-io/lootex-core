import { OrderService } from './order.service';

declare const describe: any, it: any, expect: any, jest: any;

/**
 * Review 7 Y2 (W3 H2): an order is served for filling only in the item
 * order its maker signed. One with an item without `item_index` (not, or not
 * yet, repaired at start-up) is answered with no Seaport parameters and not
 * fillable; as found its items were served in the order the rows were read
 * and the buyer's fill reverted. Model: specs/SignedOrderRepair.tla
 * "serveNeedsIndex".
 */
const item = (side: number, itemType: number, itemIndex: number | null) => ({
  side,
  itemType,
  itemIndex,
  token: '0x' + 'f'.repeat(40),
  identifierOrCriteria: '7',
  startAmount: '1',
  endAmount: '1',
  recipient: '0x' + 'a'.repeat(40),
  assetId: null,
  Currency:
    itemType <= 1
      ? { decimals: 18, address: '0x0', name: 'Ether', symbol: 'ETH', isNative: true, isWrapped: false, Blockchain: { chainId: 1868 } }
      : undefined,
});
const row = (indexes: (number | null)[]) => ({
  id: 'o',
  hash: '0xab',
  chainId: 1868,
  offerer: '0x' + 'a'.repeat(40),
  isFillable: true,
  SeaportOrderAssets: [item(0, 2, indexes[0]), item(1, 0, indexes[1])],
});

const service: any = Object.assign(Object.create(OrderService.prototype), {
  logger: { debug: jest.fn(), error: jest.fn() },
  assetService: { parseAsset: (a: unknown) => a },
  collectionService: { getCollectionSimpleByAddressAndChainId: async () => ({}) },
  accountService: { getSimpleAccountByQuery: async () => null },
});

describe('Y2: parseOrderResponse serves an order only in its signed item order', () => {
  it('every item indexed: Seaport parameters, fillable as stored', async () => {
    const order = await service.parseOrderResponse(row([0, 0]));
    expect(order.seaportOrder?.parameters.offer).toHaveLength(1);
    expect(order.isFillable).toBe(true);
  });

  it('an item without item_index: no Seaport parameters, not fillable', async () => {
    const order = await service.parseOrderResponse(row([0, null]));
    expect(order.seaportOrder).toBeNull();
    expect(order.isFillable).toBe(false);
  });
});
