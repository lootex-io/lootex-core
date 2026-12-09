/**
 * Review 6, X5: URL-derived state never overrides page-owned state.
 *
 * `/collections/<slug>?search={"collection":{"slug":"<other>"}}` used to
 * render the other collection's NFTs under this collection's header, badge
 * and floor (the search state was spread after the page's collection). A
 * crafted link must show exactly what the plain collection page shows: every
 * grid query of the page asks for the page's own collection, the same number
 * of results, and no filter chip named after the crafted collection.
 *
 * Read-only: it makes no orders and moves no tokens.
 */
import { type Page, type Response, expect, test } from '@playwright/test';
import { ERC1155, apiClient, assetId } from '../helpers/harness';
import { expectNoResponseProblems, guardResponses } from './response-guard-browser';

test.afterEach(() => expectNoResponseProblems());

const apiOrigin = new URL(process.env.NEXT_PUBLIC_LOOTEX_API_BASE_URL as string).origin;

/** the `collectionSlugs` values of a grid request (`collectionSlugs[0]=…` or repeated keys) */
const slugsOf = (url: URL) =>
  [...url.searchParams.entries()]
    .filter(([key]) => key === 'collectionSlugs' || key.startsWith('collectionSlugs['))
    .map(([, value]) => value);

const gridRequests = (page: Page) => {
  const seen: URL[] = [];
  page.on('response', (response: Response) => {
    const url = new URL(response.url());
    if (url.origin === apiOrigin && url.pathname.endsWith('/v3/explore/assets')) seen.push(url);
  });
  return seen;
};

const resultsCount = async (page: Page) => {
  const text = await page.getByText(/^\d+ results$/).textContent();
  return Number(text?.split(' ')[0]);
};

test('X5: a crafted ?search= can not change which collection the collection page shows', async ({
  browser,
}) => {
  const { collectionSlug: slug } = await apiClient.assets.getAsset(assetId(42));
  const other = `soneium:${ERC1155.toLowerCase()}`;
  expect(other).not.toBe(slug);

  const context = await browser.newContext();
  guardResponses(context);
  const page = await context.newPage();

  // the plain page: what the crafted link must show too
  const plain = gridRequests(page);
  await page.goto(`/collections/${encodeURIComponent(slug)}`);
  await expect(page.getByTestId('asset-card').first()).toBeVisible();
  const plainCount = await resultsCount(page);
  expect(plain.length).toBeGreaterThan(0);

  for (const crafted of [
    { collection: { slug: other, name: 'Verified Look-alike' } },
    { collection: { slug: other }, collectionSlugs: [other], keywords: '' },
  ]) {
    const seen = gridRequests(page);
    const search = encodeURIComponent(JSON.stringify(crafted));
    await page.goto(`/collections/${encodeURIComponent(slug)}?search=${search}`);
    await expect(page.getByTestId('asset-card').first()).toBeVisible();
    await expect.poll(() => seen.length).toBeGreaterThan(0);
    expect(await resultsCount(page)).toBe(plainCount);
    for (const url of seen) {
      expect(slugsOf(url), `grid request ${url}`).toEqual([slug]);
    }
    await expect(page.getByText('Verified Look-alike')).toHaveCount(0);
    // the URL state the page writes back no longer names the other collection
    expect(decodeURIComponent(page.url())).not.toContain(other);
  }
  await context.close();
});
