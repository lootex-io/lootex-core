/**
 * Review 5, V3 / GAP 1(b): every control of the collection page, used the way
 * a visitor uses it, against the real server. The route×param matrix tests
 * hostile input; this flow tests that what the UI itself can send is
 * accepted: price min/max with decimals, each sort option, the status filter,
 * a trait, the search box, infinite scroll, and a reload of a filtered URL.
 *
 * After every step the grid must show asset cards (or the "0 results" an
 * empty search must give), and for the whole flow NO request the page makes
 * to the frontend or the API may answer 4xx/5xx (`badStatuses`).
 *
 * Listings it makes (token ids 42, 45, 49 of the whitelisted range; no other
 * scenario or flow uses them) are cancelled at the end.
 */
import fs from 'node:fs';
import path from 'node:path';
import { type Page, type Response, expect, test } from '@playwright/test';
import {
  COLLECTION,
  addressOf,
  apiClient,
  apiOwners,
  assetId,
  cancel,
  giveNft,
  list,
  orderRow,
  waitFor,
  wallets,
} from '../helpers/harness';
import { expectNoResponseProblems, guardResponses } from './response-guard-browser';
import { connectWallet, installWallet } from './wallet';

test.describe.configure({ mode: 'serial' });

// B1 / W1 H6: any API answer that discloses internals fails the flow
test.afterEach(() => expectNoResponseProblems());

const { seller } = wallets;
const lower = (address: string) => address.toLowerCase();
const screenshotDir = process.env.E2E_SCREENSHOT_DIR as string;
fs.mkdirSync(screenshotDir, { recursive: true });
const shot = (page: Page, name: string) =>
  page.screenshot({ path: path.join(screenshotDir, `${name}.png`) });

/** token id -> listing price; 0.5 <= 42, 45 <= 1.5 < 49 */
const LISTED = { 42: '0.6', 45: '1.2', 49: '3' } as const;
const TOKENS = Object.keys(LISTED).map(Number) as (keyof typeof LISTED)[];

const apiOrigin = new URL(process.env.NEXT_PUBLIC_LOOTEX_API_BASE_URL as string).origin;
const frontendOrigin = new URL(process.env.E2E_FRONTEND_URL as string).origin;

const sellerListings = async (tokenId: number) => {
  const { orders } = await apiClient.orders.getOrders({
    offerer: addressOf(seller),
    contractAddress: COLLECTION,
    tokenId: `${tokenId}`,
    category: 'LISTING',
    isFillable: true,
    isCancelled: false,
    isExpired: false,
    limit: 50,
    page: 1,
  });
  return orders;
};

const cancelOpen = async (tokenId: number) => {
  const open = await sellerListings(tokenId);
  if (open.length === 0) return;
  await cancel(seller, open, { sync: false });
  await waitFor(`the listings of #${tokenId} to be cancelled`, async () =>
    open.every((order) => !orderRow(order.hash)?.isFillable),
  );
};

/** Every request of the page to the frontend or the API that answered 4xx/5xx. */
const watchStatuses = (page: Page) => {
  const bad: string[] = [];
  page.on('response', (response) => {
    const url = new URL(response.url());
    if (url.origin !== apiOrigin && url.origin !== frontendOrigin) return;
    if (response.status() >= 400) {
      bad.push(`${response.request().method()} ${response.url()} -> ${response.status()}`);
    }
  });
  return bad;
};

const isAssetsQuery = (response: Response, match: (url: URL) => boolean) => {
  const url = new URL(response.url());
  return url.origin === apiOrigin && url.pathname.endsWith('/v3/explore/assets') && match(url);
};

/**
 * Runs `action` and waits for the grid query it causes (the first
 * `explore/assets` request whose URL satisfies `match`); fails on a non-2xx.
 */
const query = async (page: Page, what: string, match: (url: URL) => boolean, action: () => Promise<unknown>) => {
  const answer = page.waitForResponse((response) => isAssetsQuery(response, match));
  await action();
  const response = await answer;
  expect(response.status(), `${what}: GET ${response.url()}`).toBeLessThan(300);
  return response;
};

const cards = (page: Page) => page.getByTestId('asset-card');

/** The token ids of the cards, in grid order, once the grid shows at least one. */
const gridTokenIds = async (page: Page) => {
  await expect(cards(page).first()).toBeVisible();
  return cards(page).evaluateAll((nodes) => nodes.map((node) => Number(node.getAttribute('data-token-id'))));
};

const resultsCount = async (page: Page) => {
  const text = await page.getByText(/^[\d,]+ results$/).textContent();
  return Number(text?.split(' ')[0].replaceAll(',', ''));
};

const param = (url: URL, name: string) => url.searchParams.get(name);
/** `orderStatus[0]=listing` (the SDK's array encoding) or `orderStatus=listing`. */
const hasListingStatus = (url: URL) =>
  param(url, 'orderStatus[0]') === 'listing' || param(url, 'orderStatus') === 'listing';

test('V3 / GAP 1(b): collection page controls render rows and no request fails', async ({ browser }) => {
  const asset = await apiClient.assets.getAsset(assetId(42));
  const slug = asset.collectionSlug;
  for (const tokenId of TOKENS) {
    await giveNft(tokenId, addressOf(seller));
    await waitFor(`the API to show the seller as owner of #${tokenId}`, async () =>
      (await apiOwners(tokenId)).some((o) => lower(o.address) === lower(addressOf(seller))),
    );
    await cancelOpen(tokenId);
    await list(seller, { tokenId, price: LISTED[tokenId] });
  }
  const { traits } = await apiClient.collections.getTraits({ collectionSlug: slug });
  const [traitType, values] = Object.entries(traits)[0];
  const [traitValue] = Object.keys(values);

  const context = await browser.newContext();
  guardResponses(context);
  const wallet = await installWallet(context, { kind: 'mnemonic', addressIndex: 2 });
  const page = await context.newPage();
  page.on('pageerror', (error) => console.log(`[page error] ${error.message}`));
  const bad = watchStatuses(page);
  const failures: string[] = [];
  /** Runs one step; a failure is recorded and the flow goes on, so one run shows every broken control. */
  const step = async (name: string, body: () => Promise<void>) => {
    try {
      await body();
      await shot(page, `cc-${name}`);
    } catch (error) {
      failures.push(`${name}: ${String(error).split('\n').slice(0, 3).join(' ')}`);
      await shot(page, `cc-${name}-FAILED`).catch(() => {});
      // back to an unfiltered page for the next step
      await page.goto(`/collections/${encodeURIComponent(slug)}`).catch(() => {});
    }
  };

  try {
    await query(page, 'first page', () => true, () => page.goto(`/collections/${encodeURIComponent(slug)}`));
    await connectWallet(page, wallet.address);
    expect((await gridTokenIds(page)).length).toBeGreaterThan(0);
    const total = await resultsCount(page);
    expect(total).toBeGreaterThan(20); // more than one page: infinite scroll below
    await shot(page, 'cc-0-initial');

    await step('1-price-min-decimal', async () => {
      await query(page, 'Min 0.5', (url) => param(url, 'priceMin') === '0.5', () =>
        page.getByPlaceholder('Min', { exact: true }).fill('0.5'),
      );
      const ids = await gridTokenIds(page);
      expect(ids).toEqual(expect.arrayContaining([42, 45, 49]));
    });

    await step('2-price-max-decimal', async () => {
      await query(
        page,
        'Max 1.5',
        (url) => param(url, 'priceMax') === '1.5',
        () => page.getByPlaceholder('Max', { exact: true }).fill('1.5'),
      );
      await expect(cards(page).and(page.locator('[data-token-id="49"]'))).toHaveCount(0);
      const ids = await gridTokenIds(page);
      expect(ids).toEqual(expect.arrayContaining([42, 45]));
      expect(ids).not.toContain(49);
      // the price range survives a reload (?search= in the URL)
      await query(page, 'reload with a price range', (url) => param(url, 'priceMax') === '1.5', () => page.reload());
      expect(await gridTokenIds(page)).toEqual(expect.arrayContaining([42, 45]));
      await page.getByRole('button', { name: 'Clear all' }).click();
      await expect(page.getByPlaceholder('Min', { exact: true })).toHaveValue('');
    });

    const sortTrigger = page
      .getByRole('combobox')
      .filter({ hasText: /Sort by|Price low to high|Price high to low|Rare to common|Common to rare/ });
    // each differs from the one before it (the page starts at bestListPrice):
    // the same sort again is the same query, nothing to wait for
    const sorts = [
      ['Price high to low', '-bestListPrice'],
      ['Rare to common', 'rarityRanking'],
      ['Common to rare', '-rarityRanking'],
      ['Price low to high', 'bestListPrice'],
    ] as const;
    for (const [label, sortBy] of sorts) {
      await step(`3-sort-${sortBy}`, async () => {
        await sortTrigger.click();
        await query(page, `sort ${label}`, (url) => param(url, 'sortBy') === sortBy, () =>
          page.getByRole('option', { name: label }).click(),
        );
        const ids = await gridTokenIds(page);
        if (sortBy === 'bestListPrice') {
          // listed ones first, cheapest first
          expect(ids.indexOf(42)).toBeGreaterThanOrEqual(0);
          expect(ids.indexOf(42)).toBeLessThan(ids.indexOf(45));
          expect(ids.indexOf(45)).toBeLessThan(ids.indexOf(49));
        }
        if (sortBy === '-bestListPrice') {
          expect(ids.indexOf(49)).toBeGreaterThanOrEqual(0);
          expect(ids.indexOf(49)).toBeLessThan(ids.indexOf(45));
          expect(ids.indexOf(45)).toBeLessThan(ids.indexOf(42));
        }
      });
    }

    await step('4-status-buy-now', async () => {
      await query(page, 'status Buy Now', hasListingStatus, () =>
        page.getByRole('radio', { name: 'Buy Now' }).click(),
      );
      await gridTokenIds(page);
      // every card is for sale: none says "Not for sale"
      await expect(cards(page).filter({ hasText: 'Not for sale' })).toHaveCount(0);
      expect(await gridTokenIds(page)).toEqual(expect.arrayContaining([42, 45, 49]));
      await query(page, 'status All', (url) => !hasListingStatus(url), () =>
        page.getByRole('radio', { name: 'All' }).click(),
      );
      await gridTokenIds(page);
    });

    await step('5-trait', async () => {
      await page.getByRole('button', { name: new RegExp(`^${traitType}`, 'i') }).click();
      await query(
        page,
        `trait ${traitType}=${traitValue}`,
        (url) => (param(url, 'traits') ?? '').includes(traitValue),
        () => page.getByRole('checkbox', { name: new RegExp(`^${traitValue.replace(/[()]/g, '\\$&')}`, 'i') }).click(),
      );
      const ids = await gridTokenIds(page);
      const count = await resultsCount(page);
      expect(count).toBeGreaterThan(0);
      expect(count).toBeLessThan(total);
      expect(ids.length).toBe(Math.min(count, 20));
      await page.getByRole('button', { name: 'Clear all' }).click();
    });

    const search = page.getByPlaceholder('Search items');
    await step('6-search', async () => {
      await query(page, 'search with no match', (url) => (param(url, 'keywords') ?? '').includes('zzzq'), () =>
        search.fill('zzzq'),
      );
      await expect(page.getByText(/^0 results$/)).toBeVisible();
      await expect(cards(page)).toHaveCount(0);
      const name = asset.assetName ?? asset.collectionName;
      const keyword = name.slice(0, 4);
      await query(page, `search ${keyword}`, (url) => (param(url, 'keywords') ?? '').includes(keyword.toLowerCase()) || (param(url, 'keywords') ?? '').includes(keyword), () =>
        search.fill(keyword),
      );
      expect((await gridTokenIds(page)).length).toBeGreaterThan(0);
      await query(page, 'search cleared', (url) => !param(url, 'keywords'), () => search.fill(''));
    });

    await step('7-infinite-scroll', async () => {
      // every explore/assets answer of this step: on a failure the log shows
      // which page repeated or dropped which token
      const answers: string[] = [];
      page.on('response', async (response) => {
        if (!isAssetsQuery(response, () => true)) return;
        try {
          const body = await response.json();
          const ids = (body.items ?? []).map((item: { assetTokenId?: string; tokenId?: string }) => item.assetTokenId ?? item.tokenId);
          answers.push(`${new URL(response.url()).search} -> count ${body.pagination?.count} ids ${ids.join(',')}`);
        } catch {
          answers.push(`${response.url()} -> (no JSON)`);
        }
      });
      const count = await resultsCount(page);
      let pages = 1;
      while ((await cards(page).count()) < count) {
        pages += 1;
        const nextPage = pages;
        await query(page, `page ${nextPage}`, (url) => param(url, 'page') === `${nextPage}`, () =>
          cards(page).last().scrollIntoViewIfNeeded(),
        );
        await expect.poll(() => cards(page).count()).toBeGreaterThan((nextPage - 1) * 20 - 1);
        // Moving down through the gallery must scroll the document itself.
        // The former nested grid loaded more cards while window.scrollY stayed 0.
        if (nextPage === 2) {
          await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
          await expect(page.locator('nav').first()).toBeInViewport();
        }
        if (pages > 10) throw new Error('more than 10 pages');
      }
      const ids = await gridTokenIds(page);
      if (ids.length !== count || new Set(ids).size !== ids.length) {
        console.log(`[collection-controls] results ${count}, grid ${ids.join(',')}\n${answers.join('\n')}`);
      }
      expect(ids.length).toBe(count);
      expect(new Set(ids).size).toBe(ids.length); // no card twice across pages
    });

    if (failures.length > 0) console.log(`[collection-controls] failed steps:\n${failures.join('\n')}`);
    if (bad.length > 0) console.log(`[collection-controls] 4xx/5xx answers:\n${[...new Set(bad)].join('\n')}`);
    expect(failures, 'steps that failed').toEqual([]);
    expect([...new Set(bad)], 'requests that answered 4xx/5xx').toEqual([]);
  } finally {
    await context.close();
    for (const tokenId of TOKENS) {
      await cancelOpen(tokenId).catch((error) => console.log(`[cleanup] #${tokenId}: ${error}`));
    }
  }
});
