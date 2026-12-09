import { HttpException } from '@nestjs/common';
import { MAX_OPEN_ORDERS_PER_MAKER_ASSET_SIDE, OrderService } from './order.service';

declare const describe: any, it: any, expect: any;

/**
 * Review 9 S1 (ii): at most MAX_OPEN_ORDERS_PER_MAKER_ASSET_SIDE open orders
 * per (maker, NFT, side), counting the ones the request would store; a
 * request beyond it is refused (400) before anything is stored.
 */
const checked = (maker: string, kind: 'listing' | 'offer', identifier = '7', token = '0xAbC0000000000000000000000000000000000001') => ({
  order: { offerer: maker },
  shape: { kind, nft: { token, identifier } },
});

const serviceWith = (open: number) => {
  const asked: unknown[] = [];
  const service = Object.create(OrderService.prototype) as OrderService;
  (service as any).orderStateService = {
    countOpenOrdersOfMakerAsset: async (group: unknown) => {
      asked.push(group);
      return open;
    },
  };
  return { service, asked };
};

describe('review 9 S1: open orders per (maker, asset, side) at creation', () => {
  it('the cap is 20', () => {
    expect(MAX_OPEN_ORDERS_PER_MAKER_ASSET_SIDE).toBe(20);
  });

  it('counts the stored ones and the ones of the request, per maker, token, identifier and side', async () => {
    const { service, asked } = serviceWith(18);
    const two = [checked('0xM', 'listing'), checked('0xm', 'listing')];
    await expect((service as any).assertPerAssetCap(two)).resolves.toBeUndefined();
    expect(asked).toEqual([
      { maker: '0xm', category: 'listing', token: '0xabc0000000000000000000000000000000000001', identifier: '7', adding: 2 },
    ]);
    const three = [...two, checked('0xm', 'listing')];
    const refused = await (service as any).assertPerAssetCap(three).then(() => null, (e: unknown) => e);
    expect(refused).toBeInstanceOf(HttpException);
    expect((refused as HttpException).getStatus()).toBe(400);
    expect(`${(refused as Error).message}`).toMatch(/At most 20 open listings per maker for one item/);
  });

  it('another side, token id or maker is another group', async () => {
    const { service, asked } = serviceWith(19);
    await (service as any).assertPerAssetCap([
      checked('0xm', 'listing'),
      checked('0xm', 'offer'),
      checked('0xm', 'listing', '8'),
      checked('0xn', 'listing'),
    ]);
    expect(asked.length).toBe(4);
  });
});
