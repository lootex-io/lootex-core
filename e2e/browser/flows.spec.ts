/**
 * The newest client screens and the core trade, clicked through in a real
 * (headless) browser with an injected wallet backed by anvil test keys.
 * Setup and assertions use e2e/helpers/harness.ts, like the vitest scenarios.
 */
import fs from 'node:fs';
import path from 'node:path';
import { type Browser, type Page, expect, test } from '@playwright/test';
import { parseEther } from 'viem';
import {
  COLLECTION,
  ERC1155,
  addressOf,
  apiClient,
  apiOwners,
  assetId,
  cancel,
  availableUnits,
  erc1155Balance,
  freshErc1155,
  giveNft,
  list,
  makeOffer,
  orderRow,
  ownerOf,
  signInApiClient,
  testClient,
  waitFor,
  wallets,
  wrapEth,
} from '../helpers/harness';
import { expectNoResponseProblems, guardResponses } from './response-guard-browser';
import { type WalletSpec, connectWallet, installWallet } from './wallet';

test.describe.configure({ mode: 'serial' });

// B1 / W1 H6: any API answer that discloses internals fails the flow
test.afterEach(() => expectNoResponseProblems());

const { seller, buyer, creator, bidder } = wallets;
const lower = (address: string) => address.toLowerCase();
const shortName = process.env.NEXT_PUBLIC_CHAIN_SHORT_NAME as string;

/** Contract wallet that accepts every ERC-1271 signature: `return 0x1626ba7e` (as in tests/07). */
const ALWAYS_VALID_ERC1271 = '0x631626ba7e60e01b60005260206000f3';

const screenshotDir = process.env.E2E_SCREENSHOT_DIR as string;
fs.mkdirSync(screenshotDir, { recursive: true });
const shot = (page: Page, name: string) =>
  page.screenshot({ path: path.join(screenshotDir, `${name}.png`) });

const MNEMONIC_INDEX = { seller: 1, buyer: 2 } as const;
// wallets.bidder (harness wallet(4)) is not a browser wallet here: it only makes the offer
const asWallet = (name: keyof typeof MNEMONIC_INDEX): WalletSpec => ({
  kind: 'mnemonic',
  addressIndex: MNEMONIC_INDEX[name],
});

/** A fresh browser context with its own wallet; returns a connected page at `url`. */
const openAs = async (browser: Browser, spec: WalletSpec, url: string) => {
  const context = await browser.newContext();
  guardResponses(context);
  const wallet = await installWallet(context, spec);
  const page = await context.newPage();
  page.on('pageerror', (error) => console.log(`[page error] ${error.message}`));
  await page.goto(url);
  await connectWallet(page, wallet.address);
  return { context, page, wallet };
};

const assetUrl = (tokenId: number | bigint, contract: string = COLLECTION) =>
  `/assets/${shortName}/${contract}/${tokenId}`;

/** Waits until the API (asset page "owned by") shows `owner` for an ERC-721 token. */
const waitForApiOwner = (tokenId: number, owner: string) =>
  waitFor(`the API to show ${owner} as owner of #${tokenId}`, async () => {
    const owners = await apiOwners(tokenId);
    return owners.some((o) => lower(o.address) === lower(owner));
  });

/** Hashes of the fillable listings of a token by `offerer`. */
const fillableListings = async (tokenId: number | bigint, offerer: string, contract: string = COLLECTION) => {
  const { orders } = await apiClient.orders.getOrders({
    offerer: offerer as `0x${string}`,
    contractAddress: contract as `0x${string}`,
    tokenId: tokenId.toString(),
    category: 'LISTING',
    isFillable: true,
    isCancelled: false,
    isExpired: false,
    limit: 50,
    page: 1,
  });
  return orders;
};

/** Waits for a fillable listing that was not among `before`. */
const newListing = async (
  tokenId: number | bigint,
  offerer: string,
  before: { hash: string }[],
) => {
  const known = new Set(before.map((o) => o.hash));
  const { value } = await waitFor(`a new listing of #${tokenId}`, async () =>
    (await fillableListings(tokenId, offerer)).find((o) => !known.has(o.hash)),
  );
  return value;
};

/** Sell modal on the asset page: price, approvals if any, signature. */
const listFromAssetPage = async (page: Page, price: string, prefix: string) => {
  await page.getByRole('button', { name: /^(List|List Again)$/ }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByText('Create Listing')).toBeVisible();
  await dialog.getByPlaceholder('Enter price').fill(price);
  await dialog.getByText('You will receive').click(); // opens the fee breakdown
  await shot(page, `${prefix}-sell-modal`);
  await dialog.getByRole('button', { name: 'Continue' }).click();
  await expect(dialog.getByText('Submit Listing')).toBeVisible();
  const approve = dialog.getByRole('button', { name: /^Approve/ });
  const sign = dialog.getByRole('button', { name: 'Sign Listings' });
  await expect(approve.or(sign)).toBeVisible();
  if (await approve.isVisible()) {
    await shot(page, `${prefix}-sell-approve`);
    await approve.click();
  }
  await expect(sign).toBeVisible();
  await sign.click();
  await expect(dialog.getByText('Listing Created Successfully')).toBeVisible();
  await shot(page, `${prefix}-sell-done`);
  await dialog.getByRole('button', { name: 'Done' }).click();
};

/** Purchase modal from the asset page's "Buy Now"; `quantity` for ERC-1155 listings. */
const buyFromAssetPage = async (page: Page, prefix: string, quantity?: number) => {
  await page.getByRole('button', { name: 'Buy Now' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByText('Review Purchase Details')).toBeVisible();
  if (quantity !== undefined) {
    const input = dialog.getByLabel(/^Quantity of #/);
    await input.fill(String(quantity));
    await input.blur();
    await expect(input).toHaveValue(String(quantity));
  }
  await shot(page, `${prefix}-purchase-review`);
  await dialog.getByRole('button', { name: 'Continue' }).click();
  await expect(dialog.getByText('Purchase Items').first()).toBeVisible();
  const approve = dialog.getByRole('button', { name: 'Approve' });
  const purchase = dialog.getByRole('button', { name: 'Purchase', exact: true });
  await expect(approve.or(purchase)).toBeVisible();
  if (await approve.isVisible()) await approve.click();
  await purchase.click();
  await expect(dialog.getByText('Purchase Completed Successfully')).toBeVisible();
  await shot(page, `${prefix}-purchase-done`);
};

test.describe('browser flows', () => {
  test('a. creator fee: the collection owner sets 5% and a new listing pays it', async ({ browser }) => {
    const asset = await apiClient.assets.getAsset(assetId(43));
    const slug = asset.collectionSlug;
    const owner = asset.collectionOwnerAddress as `0x${string}`;
    await testClient.setCode({ address: owner, bytecode: ALWAYS_VALID_ERC1271 });

    const setFeeThroughApi = async (fee: { isCreatorFee: boolean; creatorFee: number }) => {
      const ownerApi = await signInApiClient(owner, async () => `0x${'11'.repeat(65)}`);
      const collection = await apiClient.collections.getCollection(slug);
      // the GET answer keeps the other editable fields as they are (the PUT
      // writes name, images, description from the body); the SDK sends only
      // the CollectionUpdateDTO fields of it, never id/slug/stats (W6 H2)
      await ownerApi.collections.updateCollection({
        ...collection,
        ...fee,
        creatorFeeAddress: addressOf(creator),
      } as unknown as Parameters<typeof ownerApi.collections.updateCollection>[0]);
    };
    const feeVisibleOnAssets = (fee: { isCreatorFee: boolean; creatorFee: number }) =>
      waitFor('the asset API to show the creator fee', async () => {
        const a = await apiClient.assets.getAsset(assetId(43));
        return a.collectionIsCreatorFee === fee.isCreatorFee && Number(a.collectionCreatorFee) === fee.creatorFee;
      });

    const ownerSession = await openAs(browser, { kind: 'contract', address: owner }, `/collections/${slug}`);
    const { page } = ownerSession;
    try {
      // the owner signs in from the wallet menu (session row)
      await page.getByRole('button', { name: /^0x[0-9a-fA-F]{4}\.\.\./ }).first().click();
      const walletDialog = page.getByRole('dialog');
      await walletDialog.getByRole('button', { name: 'Sign in' }).click();
      await expect(walletDialog.getByText(/Signed in as/)).toBeVisible();
      await shot(page, 'a1-owner-signed-in');
      await page.keyboard.press('Escape');

      // creator fee form: on, 5%, recipient = the creator test wallet
      await page.getByRole('button', { name: 'Creator fee' }).click();
      const dialog = page.getByRole('dialog');
      await expect(dialog.getByRole('heading', { name: 'Creator Fee' })).toBeVisible();
      const toggle = dialog.getByRole('switch');
      if ((await toggle.getAttribute('aria-checked')) !== 'true') await toggle.click();
      await dialog.getByLabel('Recipient address').fill(addressOf(creator));
      await dialog.getByLabel('Fee (%)').fill('5');
      await shot(page, 'a2-creator-fee-form');
      await dialog.getByRole('button', { name: 'Save' }).click();
      await expect(page.getByText('Creator fee saved').first()).toBeVisible();
      await expect(dialog).toBeHidden();
      await shot(page, 'a3-creator-fee-saved');

      const collection = await apiClient.collections.getCollection(slug);
      expect(collection.isCreatorFee).toBe(true);
      expect(Number(collection.creatorFee)).toBe(5);
      expect(lower(collection.creatorFeeAddress ?? '')).toBe(lower(addressOf(creator)));
      await feeVisibleOnAssets({ isCreatorFee: true, creatorFee: 5 });

      // a new listing by the seller, through the sell modal, carries the fee
      await giveNft(43, addressOf(seller));
      await waitForApiOwner(43, addressOf(seller));
      const before = await fillableListings(43, addressOf(seller));
      const sellerSession = await openAs(browser, asWallet('seller'), assetUrl(43));
      try {
        await listFromAssetPage(sellerSession.page, '0.04', 'a4');
      } finally {
        await sellerSession.context.close();
      }
      const order = await newListing(43, addressOf(seller), before);
      const fee = order.seaportOrder.parameters.consideration.find(
        (item) => lower(item.recipient) === lower(addressOf(creator)),
      );
      expect(fee?.startAmount.toString()).toBe(parseEther('0.002').toString());

      // and off again, through the same form
      await page.reload();
      await page.getByRole('button', { name: 'Creator fee' }).click();
      await expect(dialog.getByRole('heading', { name: 'Creator Fee' })).toBeVisible();
      if ((await toggle.getAttribute('aria-checked')) === 'true') await toggle.click();
      await dialog.getByLabel('Fee (%)').fill('0');
      await shot(page, 'a5-creator-fee-off-form');
      await dialog.getByRole('button', { name: 'Save' }).click();
      await expect(page.getByText('Creator fee saved').first()).toBeVisible();
      const after = await apiClient.collections.getCollection(slug);
      expect(after.isCreatorFee).toBe(false);
      expect(Number(after.creatorFee)).toBe(0);
      await feeVisibleOnAssets({ isCreatorFee: false, creatorFee: 0 });
    } finally {
      // whatever happened above, leave the collection without a creator fee
      const current = await apiClient.collections.getCollection(slug);
      if (current.isCreatorFee || Number(current.creatorFee) !== 0) {
        await setFeeThroughApi({ isCreatorFee: false, creatorFee: 0 });
        await feeVisibleOnAssets({ isCreatorFee: false, creatorFee: 0 });
      }
      await ownerSession.context.close();
    }
  });

  test('b. ERC-1155: the buyer takes 3 of a 10-unit listing', async ({ browser }) => {
    const tokenId = await freshErc1155(addressOf(seller), 10n);
    const order = await list(seller, {
      tokenId,
      price: '0.001',
      quantity: 10,
      contract: ERC1155,
      tokenType: 'ERC1155',
    });
    expect(availableUnits(order.hash)).toBe('10');

    const { page, context } = await openAs(browser, asWallet('buyer'), assetUrl(tokenId, ERC1155));
    try {
      await expect(page.getByRole('button', { name: 'Buy Now' })).toBeVisible();
      // no stray "0" above the price (price-box.tsx rendered a falsy isOwner of 0
      // while the API had no owners for the fresh token yet; timing-dependent)
      const priceBox = page.locator('div.rounded-lg', { has: page.getByText('Best price') }).last();
      await expect(priceBox.getByText('0', { exact: true })).toHaveCount(0);
      await shot(page, 'b1-erc1155-asset-page');
      await buyFromAssetPage(page, 'b2', 3);
    } finally {
      await context.close();
    }

    expect(await erc1155Balance(addressOf(buyer), tokenId)).toBe(3n);
    expect(await erc1155Balance(addressOf(seller), tokenId)).toBe(7n);
    await waitFor('the order book to show 7 units left', async () => availableUnits(order.hash) === '7');
    expect(orderRow(order.hash)?.isFillable).toBe(true);
  });

  test('sell: a creator fee change after preview stops before wallet approval or signing', async ({ browser }) => {
    const tokenId = 44;
    await giveNft(tokenId, addressOf(seller));
    await waitForApiOwner(tokenId, addressOf(seller));
    const { page, context } = await openAs(browser, asWallet('seller'), assetUrl(tokenId));
    try {
      await page.getByRole('button', { name: /^(List|List Again)$/ }).click();
      const dialog = page.getByRole('dialog');
      await dialog.getByPlaceholder('Enter price').fill('1');
      const next = dialog.getByRole('button', { name: 'Continue' });
      await expect(next).toBeEnabled();
      await page.route('**/v3/assets/**', async (route) => {
        if (!new URL(route.request().url()).pathname.endsWith('/' + tokenId)) return route.fallback();
        const response = await route.fetch();
        const asset = await response.json();
        await route.fulfill({ response, json: {
          ...asset, collectionCreatorFee: '10', collectionCreatorFeeAddress: addressOf(creator),
          collectionIsCreatorFee: true,
        } });
      });
      await next.click();
      await expect(dialog.getByText(/Fees changed. Review the updated proceeds/)).toBeVisible();
      await expect(dialog.getByText('Submit Listing')).toHaveCount(0);
      await expect(dialog.getByRole('button', { name: 'Sign Listings' })).toHaveCount(0);
    } finally {
      await context.close();
    }
  });

  test('c. core trade: list from the asset page, buy from the asset page', async ({ browser }) => {
    const tokenId = 44;
    await giveNft(tokenId, addressOf(seller));
    await waitForApiOwner(tokenId, addressOf(seller));

    const before = await fillableListings(tokenId, addressOf(seller));
    const sellerSession = await openAs(browser, asWallet('seller'), assetUrl(tokenId));
    try {
      await shot(sellerSession.page, 'c1-seller-asset-page');
      await listFromAssetPage(sellerSession.page, '0.01', 'c2');
    } finally {
      await sellerSession.context.close();
    }
    const order = await newListing(tokenId, addressOf(seller), before);

    const buyerSession = await openAs(browser, asWallet('buyer'), assetUrl(tokenId));
    try {
      await expect(buyerSession.page.getByRole('button', { name: 'Buy Now' })).toBeVisible();
      await shot(buyerSession.page, 'c3-buyer-asset-page');
      await buyFromAssetPage(buyerSession.page, 'c4');
    } finally {
      await buyerSession.context.close();
    }

    expect(lower(await ownerOf(tokenId))).toBe(lower(addressOf(buyer)));
    await waitFor('the order to be marked filled', async () => {
      const row = orderRow(order.hash);
      return row && !row.isFillable;
    });
    // the API no longer offers it, and lists it among the unfillable orders
    const offered = await apiClient.orders.getOrders({ hash: order.hash, isFillable: true, limit: 1, page: 1 });
    expect(offered.orders).toHaveLength(0);
    const done = await apiClient.orders.getOrders({ hash: order.hash, isFillable: false, limit: 1, page: 1 });
    expect(done.orders[0]?.hash).toBe(order.hash);
  });

  test('d. S3: an offer on a profile page never opens the purchase modal; the holder accepts it', async ({ browser }) => {
    const tokenId = 46;
    await giveNft(tokenId, addressOf(seller));
    await waitForApiOwner(tokenId, addressOf(seller));
    await wrapEth(bidder, '0.1');
    // a second run of the suite: the offer of the first one is cancelled at
    // its end, but a run that stopped half-way may have left one open
    const leftover = await apiClient.orders.getOrders({
      contractAddress: COLLECTION,
      tokenId: `${tokenId}`,
      category: 'OFFER',
      isFillable: true,
      offerer: addressOf(bidder),
      limit: 20,
      page: 1,
    } as Parameters<typeof apiClient.orders.getOrders>[0]);
    if (leftover.orders.length > 0) await cancel(bidder, leftover.orders);
    const offer = await makeOffer(bidder, { tokenId, price: '0.003' });
    expect(offer.category).toBe('offer');
    const profile = `/users/${addressOf(bidder)}`;

    const openOffersTab = async (page: Page) => {
      await page.getByRole('tab', { name: 'Offers' }).click();
      await expect(page.getByRole('tab', { name: 'Offers Made' })).toBeVisible();
    };

    // a visitor who does not hold the token: the price is text, no button
    const visitor = await openAs(browser, asWallet('buyer'), profile);
    try {
      await openOffersTab(visitor.page);
      const row = visitor.page.getByRole('row').filter({ hasText: `#${tokenId}` });
      await expect(row).toBeVisible();
      await shot(visitor.page, 'd1-offer-row-visitor');
      await expect(row.getByRole('button', { name: /Accept/ })).toHaveCount(0);
      // clicking the price does nothing that leads to a purchase
      await row.getByText(/0\.003/).first().click();
      await expect(visitor.page.getByText('Review Purchase Details')).toHaveCount(0);
    } finally {
      await visitor.context.close();
    }

    // the holder: Accept opens the accept-offer modal, never "Review Purchase Details"
    const holder = await openAs(browser, asWallet('seller'), profile);
    try {
      await openOffersTab(holder.page);
      const row = holder.page.getByRole('row').filter({ hasText: `#${tokenId}` });
      const accept = row.getByRole('button', { name: /Accept/ });
      await expect(accept).toBeVisible();
      await accept.click();
      const dialog = holder.page.getByRole('dialog');
      await expect(dialog.getByText('Review Offer Details')).toBeVisible();
      await expect(dialog.getByText('Review Purchase Details')).toHaveCount(0);
      await expect(dialog.getByText('You will receive')).toBeVisible();
      await shot(holder.page, 'd2-holder-accept-review');
      await holder.page.keyboard.press('Escape');
    } finally {
      await holder.context.close();
    }
    // nothing was filled
    expect(lower(await ownerOf(tokenId))).toBe(lower(addressOf(seller)));
    expect(orderRow(offer.hash)?.isFillable).toBe(true);
    // leave the token as found: the bidder withdraws the offer
    await cancel(bidder, [offer]);
    await waitFor('the offer to be cancelled', async () => !orderRow(offer.hash)?.isFillable);
  });
});
