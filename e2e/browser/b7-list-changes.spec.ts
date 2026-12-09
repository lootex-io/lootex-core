/**
 * B7 (review 4, U11): the list the buyer clicked changes before the purchase
 * is confirmed. Whatever the order book answers after the click, the purchase
 * modal either refuses or shows the new checked values and makes the buyer
 * accept them; it never sends a fulfilment for something other than what was
 * shown.
 *
 *   1. real change: the listing is cancelled and replaced (another price)
 *      after the page showed it → the old line is skipped, nothing to pay;
 *   2. substituted order: the order fetched for the clicked hash is the
 *      listing of ANOTHER token (a wrong or stale order-book answer, made here
 *      with a route) → refused: not the item clicked;
 *   3. stale price: the list showed a lower price than the order charges →
 *      "price changed" with both prices; Continue only after the buyer
 *      accepts the new one, and then exactly the checked price is paid.
 */
import fs from 'node:fs';
import path from 'node:path';
import { type Browser, type Page, type Route, expect, test } from '@playwright/test';
import {
  COLLECTION,
  addressOf,
  apiClient,
  apiOwners,
  cancel,
  ethBalance,
  giveNft,
  list,
  orderRow,
  ownerOf,
  waitFor,
  wallets,
} from '../helpers/harness';
import { expectNoResponseProblems, guardResponses } from './response-guard-browser';
import { connectWallet, installWallet } from './wallet';

test.describe.configure({ mode: 'serial' });

// B1 / W1 H6: any API answer that discloses internals fails the flow
test.afterEach(() => expectNoResponseProblems());

const { seller, buyer } = wallets;
const lower = (address: string) => address.toLowerCase();
const shortName = process.env.NEXT_PUBLIC_CHAIN_SHORT_NAME as string;
const screenshotDir = process.env.E2E_SCREENSHOT_DIR as string;
fs.mkdirSync(screenshotDir, { recursive: true });
const shot = (page: Page, name: string) =>
  page.screenshot({ path: path.join(screenshotDir, `${name}.png`) });

// token ids no other scenario or flow uses (whitelisted range 0–49)
const CLICKED = 47;
const OTHER = 48;

const assetUrl = (tokenId: number) => `/assets/${shortName}/${COLLECTION}/${tokenId}`;

const openAsBuyer = async (browser: Browser, url: string) => {
  const context = await browser.newContext();
  guardResponses(context);
  const wallet = await installWallet(context, { kind: 'mnemonic', addressIndex: 2 });
  const page = await context.newPage();
  page.on('pageerror', (error) => console.log(`[page error] ${error.message}`));
  await page.goto(url);
  await connectWallet(page, wallet.address);
  return { context, page };
};

const fillableListings = async (tokenId: number) => {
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

/** Cancels the seller's open listings of `tokenId` and waits for the order book to see it. */
const cancelOpen = async (tokenId: number) => {
  const open = await fillableListings(tokenId);
  if (open.length === 0) return;
  await cancel(seller, open, { sync: false });
  await waitFor(`the listings of #${tokenId} to be cancelled`, async () =>
    open.every((order) => !orderRow(order.hash)?.isFillable),
  );
};

const ownedBySeller = async (tokenId: number) => {
  await giveNft(tokenId, addressOf(seller));
  await waitFor(`the API to show the seller as owner of #${tokenId}`, async () =>
    (await apiOwners(tokenId)).some((o) => lower(o.address) === lower(addressOf(seller))),
  );
  await cancelOpen(tokenId);
};

/** The listings tab of the asset page and the buy button of the row showing `price`. */
const listingRowButton = async (page: Page, price: string) => {
  await page.getByRole('tab', { name: /^Listings/ }).click();
  const panel = page.getByRole('tabpanel');
  const button = panel.getByRole('button', { name: new RegExp(`^${price.replace('.', '\\.')}`) });
  await expect(button).toBeVisible();
  return button;
};

const isOrdersRequest = (route: Route) => {
  const url = new URL(route.request().url());
  return route.request().method() === 'GET' && url.pathname.endsWith('/v3/orders') ? url : undefined;
};

test('B7: the listing changes between the click and the confirmation', async ({ browser }) => {
  await ownedBySeller(CLICKED);
  await ownedBySeller(OTHER);
  const first = await list(seller, { tokenId: CLICKED, price: '0.01' });
  const other = await list(seller, { tokenId: OTHER, price: '0.02' });

  const { page, context } = await openAsBuyer(browser, assetUrl(CLICKED));
  const dialog = page.getByRole('dialog');
  let replacement: Awaited<ReturnType<typeof list>> | undefined;
  try {
    // 1. shown at 0.01; the seller cancels it and relists at 0.03 before the click
    const stale = await listingRowButton(page, '0.01');
    await shot(page, 'b7-1-row-shown');
    await cancel(seller, [first], { sync: false });
    await waitFor('the first listing to be cancelled', async () => !orderRow(first.hash)?.isFillable);
    replacement = await list(seller, { tokenId: CLICKED, price: '0.03' });
    await stale.click();
    // refused either before the modal (the order book no longer returns it)
    // or in it (validated on chain: skipped, nothing to pay)
    const notFound = page.getByText('Unable to purchase').first();
    const skipped = dialog.getByText(/items were skipped/);
    await expect(notFound.or(skipped)).toBeVisible();
    await shot(page, 'b7-1-cancelled-line-refused');
    if (await skipped.isVisible()) {
      await expect(dialog.getByRole('button', { name: 'Continue' })).toBeDisabled();
      await page.keyboard.press('Escape');
      await expect(dialog).toBeHidden();
    }

    // 2. the order fetched for the clicked hash is another token's listing
    const clickedHash = lower(replacement.hash);
    await page.route('**/v3/orders?*', async (route) => {
      const url = isOrdersRequest(route);
      if (!url || lower(url.searchParams.get('hash') ?? '') !== clickedHash) return route.fallback();
      url.searchParams.set('hash', other.hash);
      const response = await route.fetch({ url: url.toString() });
      const body = await response.json();
      for (const order of body.orders ?? []) order.hash = replacement?.hash;
      await route.fulfill({ response, json: body });
    });
    await page.reload();
    await (await listingRowButton(page, '0.03')).click();
    await expect(dialog.getByText('Review Purchase Details')).toBeVisible();
    await shot(page, 'b7-2-substituted-order');
    console.log(`[b7-2 dialog] ${(await dialog.innerText()).replace(/\s+/g, ' ')}`);
    await expect.soft(dialog.getByText(/not the item you clicked/)).toBeVisible();
    await expect.soft(dialog.getByRole('button', { name: 'Continue' })).toBeDisabled();
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await page.unrouteAll({ behavior: 'wait' });

    // 3. the list shows 0.001 for the order that charges 0.03
    await page.route('**/v3/orders?*', async (route) => {
      const url = isOrdersRequest(route);
      if (!url || url.searchParams.get('hash') || url.searchParams.get('category') !== 'LISTING') {
        return route.fallback();
      }
      const response = await route.fetch();
      const body = await response.json();
      for (const order of body.orders ?? []) {
        order.price = 0.001;
        order.perPrice = 0.001;
      }
      await route.fulfill({ response, json: body });
    });
    await page.reload();
    await (await listingRowButton(page, '0.001')).click();
    await expect(dialog.getByText('Review Purchase Details')).toBeVisible();
    console.log(`[b7-3 dialog] ${(await dialog.innerText()).replace(/\s+/g, ' ')}`);
    const changed = dialog.getByRole('alert').filter({ hasText: 'The price changed since you clicked' });
    await expect(changed).toBeVisible();
    await expect(changed).toContainText('0.001');
    await expect(changed).toContainText('0.03');
    const continueButton = dialog.getByRole('button', { name: 'Continue' });
    await expect(continueButton).toBeDisabled();
    await shot(page, 'b7-3-price-changed');
    await changed.getByRole('button', { name: 'Accept new price' }).click();
    await expect(continueButton).toBeEnabled();
    // what is paid is the checked price, shown as such
    await expect(dialog.getByText('You will pay').locator('..')).toContainText('0.03');

    const sellerBefore = await ethBalance(addressOf(seller));
    await continueButton.click();
    await expect(dialog.getByText('Purchase Items').first()).toBeVisible();
    const approve = dialog.getByRole('button', { name: 'Approve' });
    const purchase = dialog.getByRole('button', { name: 'Purchase', exact: true });
    await expect(approve.or(purchase)).toBeVisible();
    if (await approve.isVisible()) await approve.click();
    await purchase.click();
    await expect(dialog.getByText('Purchase Completed Successfully')).toBeVisible();
    await shot(page, 'b7-3-bought-at-checked-price');

    expect(lower(await ownerOf(CLICKED))).toBe(lower(addressOf(buyer)));
    // the other token was never touched
    expect(lower(await ownerOf(OTHER))).toBe(lower(addressOf(seller)));
    // the seller received at most the checked 0.03 (less the fees in it), never more
    const { value: received } = await waitFor('the seller to be paid', async () => {
      const delta = (await ethBalance(addressOf(seller))) - sellerBefore;
      return delta > 0n ? delta : undefined;
    });
    console.log(`[b7-3] seller received ${received} wei for the 0.03 listing`);
    expect(received <= 30_000_000_000_000_000n).toBe(true);
    await waitFor('the order to be marked filled', async () => !orderRow(replacement?.hash ?? '')?.isFillable);
  } finally {
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await context.close();
    // leave no open listing of either token behind
    for (const tokenId of [CLICKED, OTHER]) {
      await cancelOpen(tokenId).catch((error) => console.log(`[cleanup] #${tokenId}: ${error}`));
    }
  }
});
