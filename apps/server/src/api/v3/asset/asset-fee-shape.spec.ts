/**
 * Review 4, U14: the client builds listings and offers from list rows too;
 * the list shapes carried only the creator fee percent (no recipient, no
 * enabled flag), so an order started from a list row omitted the fee and the
 * server refused it. Every asset / collection shape carries the full fee
 * triple, as the single-asset shape (AssetInfo) does.
 */
import { lastValueFrom, of } from 'rxjs';
import { AssetInfo, AssetList, NewAssetList } from './asset.interceptor';
import { CollectionListInterceptor } from '../collection/collection.interceptor';
import { AssetService } from './asset.service';

declare const describe: any, it: any, expect: any;

const RECIPIENT = '0x00000000000000000000000000000000000000aa';
const collection = {
  id: 'c1',
  slug: 's',
  contractAddress: '0x00000000000000000000000000000000000000cc',
  creatorFee: '2.5',
  creatorFeeAddress: RECIPIENT,
  isCreatorFee: true,
};
const context: any = {
  switchToHttp: () => ({ getRequest: () => ({ query: { page: '1', limit: '10' } }) }),
};
const run = (interceptor: any, data: unknown) =>
  lastValueFrom(interceptor.intercept(context, { handle: () => of(data) }));

const TRIPLE = {
  collectionCreatorFee: '2.5',
  collectionCreatorFeeAddress: RECIPIENT,
  collectionIsCreatorFee: true,
};

describe('U14: every asset / collection shape carries the full creator fee', () => {
  it('AssetInfo (the single asset) — the reference shape', async () => {
    const out: any = await run(new AssetInfo(), { id: 'a', Collection: collection });
    expect(out).toMatchObject(TRIPLE);
  });

  it('AssetList (assets, collection all-assets, contract assets)', async () => {
    const out: any = await run(new AssetList(), {
      rows: [{ id: 'a', Collection: collection }],
      count: 1,
    });
    expect(out.items[0]).toMatchObject(TRIPLE);
  });

  it('NewAssetList (explore)', async () => {
    const out: any = await run(new NewAssetList(), {
      rows: [{ id: 'e', Asset: { id: 'a' }, Contract: { id: 'k' }, Collection: collection }],
      count: 1,
    });
    expect(out.items[0]).toMatchObject(TRIPLE);
  });

  it('AssetService.parseAsset (order asset lists)', () => {
    const out = AssetService.prototype.parseAsset.call({}, { id: 'a', Collection: collection });
    expect(out).toMatchObject(TRIPLE);
  });

  it('CollectionListInterceptor (collections lists)', async () => {
    const out: any = await run(new CollectionListInterceptor(), { rows: [collection], count: 1 });
    expect(out.collections[0]).toMatchObject({
      creatorFee: '2.5',
      creatorFeeAddress: RECIPIENT,
      isCreatorFee: true,
    });
  });
});
