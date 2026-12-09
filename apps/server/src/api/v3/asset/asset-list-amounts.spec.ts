/**
 * Review 4 (W5 handoff H4): explore's asset list (NewAssetList) gave the
 * best LISTING's startAmount / availableAmount from the best OFFER's items.
 * Explore's query (ExploreCoreService.findAssetsByIds) must also load
 * `itemType`, which picks the NFT item.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { lastValueFrom, of } from 'rxjs';
import { NewAssetList } from './asset.interceptor';

declare const describe: any, it: any, expect: any;

const context: any = {
  switchToHttp: () => ({ getRequest: () => ({ query: { page: '1', limit: '10' } }) }),
};

describe('NewAssetList listing amounts (W5 H4)', () => {
  it("are the listing's NFT item amounts, not the offer's", async () => {
    const out: any = await lastValueFrom(
      new NewAssetList().intercept(context, {
        handle: () =>
          of({
            rows: [
              {
                id: 'e',
                Asset: { id: 'a' },
                Contract: { id: 'k' },
                Collection: { id: 'c' },
                bestListingOrder: {
                  id: 'L',
                  SeaportOrderAssets: [
                    { itemType: 3, startAmount: '10', availableAmount: '7' },
                    { itemType: 0, startAmount: '999', availableAmount: '999' },
                  ],
                },
                bestOfferOrder: {
                  id: 'O',
                  SeaportOrderAssets: [{ itemType: 3, startAmount: '2', availableAmount: '1' }],
                },
              },
            ],
            count: 1,
          }),
      }),
    );
    expect(out.items[0].order.listing).toMatchObject({ startAmount: '10', availableAmount: '7' });
  });

  it('explore loads itemType for both best-order item includes', () => {
    const src = readFileSync(join(__dirname, '../explore/explore-core.service.ts'), 'utf8');
    const lists = src.match(/attributes: \[[^\]]*'availableAmount'[^\]]*\]/g) ?? [];
    expect(lists.length).toBe(2);
    for (const list of lists) expect(list).toContain("'itemType'");
  });
});
