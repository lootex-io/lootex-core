/**
 * Review 5, in a real browser:
 *
 *   V15  an ERC-1155 purchase starts at ONE unit (the card / price box show
 *        one unit's price, labelled "/ unit"), not every unit for sale;
 *   (a)  a listing that became CHEAPER than the price clicked needs no
 *        "Accept new price": the modal shows the new price and the purchase
 *        goes on at it (a dearer one still needs acceptance: b7-list-changes
 *        case 3) — orchestrator default, NOT yet confirmed by the product owner;
 *   V20  the creator-fee dialog sends only the three fee fields: a collection
 *        whose stored logo is a legacy http:// URL can still change its fee;
 *   (b)  an ERC-1155 transfer has a quantity field (default 1, max = held)
 *        and moves that many units — orchestrator default, NOT yet confirmed.
 *
 * Fresh ERC-1155 ids (freshErc1155) and the collection of token 43 (flow a of
 * flows.spec.ts) are used; every flow leaves fees, logos and listings as found.
 */
import fs from 'node:fs';
import path from 'node:path';
import { type Browser, type Page, type Route, expect, test } from '@playwright/test';
import { mnemonicToAccount } from 'viem/accounts';
import {
  ERC1155,
  addressOf,
  apiClient,
  apiOwners,
  assetId,
  cancel,
  erc1155Balance,
  freshErc1155,
  list,
  orderRow,
  signInApiClient,
  sql,
  testClient,
  waitFor,
  wallets,
} from '../helpers/harness';
import { expectNoResponseProblems, guardResponses } from './response-guard-browser';
import { type WalletSpec, connectWallet, installWallet } from './wallet';

test.describe.configure({ mode: 'serial' });

// B1 / W1 H6: any API answer that discloses internals fails the flow
test.afterEach(() => expectNoResponseProblems());

const { seller, buyer, creator } = wallets;
const lower = (address: string) => address.toLowerCase();
const shortName = process.env.NEXT_PUBLIC_CHAIN_SHORT_NAME as string;
const screenshotDir = process.env.E2E_SCREENSHOT_DIR as string;
fs.mkdirSync(screenshotDir, { recursive: true });
const shot = (page: Page, name: string) =>
  page.screenshot({ path: path.join(screenshotDir, `${name}.png`) });

/** Contract wallet that accepts every ERC-1271 signature (as in flows.spec.ts). */
const ALWAYS_VALID_ERC1271 = '0x631626ba7e60e01b60005260206000f3';
const ANVIL_MNEMONIC = 'test test test test test test test test test test test junk';
/** anvil account 9: no other scenario or flow uses it; it only holds what (b) mints */
const HOLDER_INDEX = 9;
const holder = mnemonicToAccount(ANVIL_MNEMONIC, { addressIndex: HOLDER_INDEX }).address;

const asBuyer: WalletSpec = { kind: 'mnemonic', addressIndex: 2 };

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

const erc1155Url = (tokenId: bigint) => `/assets/${shortName}/${ERC1155}/${tokenId}`;

const listErc1155 = (tokenId: bigint, units: number, price: string) =>
  list(seller, { tokenId, price, quantity: units, contract: ERC1155, tokenType: 'ERC1155' });

/** Purchase modal: from "Continue" to "Purchase Completed Successfully". */
const completePurchase = async (page: Page) => {
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: 'Continue' }).click();
  await expect(dialog.getByText('Purchase Items').first()).toBeVisible();
  const approve = dialog.getByRole('button', { name: 'Approve' });
  const purchase = dialog.getByRole('button', { name: 'Purchase', exact: true });
  await expect(approve.or(purchase)).toBeVisible();
  if (await approve.isVisible()) await approve.click();
  await purchase.click();
  await expect(dialog.getByText('Purchase Completed Successfully')).toBeVisible();
};

test('V15: an ERC-1155 purchase starts at one unit, the price is labelled per unit', async ({ browser }) => {
  const tokenId = await freshErc1155(addressOf(seller), 50n);
  const order = await listErc1155(tokenId, 50, '0.001');
  const { page, context } = await openAs(browser, asBuyer, erc1155Url(tokenId));
  try {
    const priceBox = page.locator('div.rounded-lg', { has: page.getByText('Best price') }).last();
    await expect(priceBox.getByText('/ unit').first()).toBeVisible();
    await page.getByRole('button', { name: 'Buy Now' }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByText('Review Purchase Details')).toBeVisible();
    // one unit until the buyer asks for more (it used to pre-fill all 50: "You will pay 0.05")
    await expect(dialog.getByLabel(/^Quantity of #/)).toHaveValue('1');
    const pay = dialog.getByText('You will pay').locator('..');
    await expect(pay).toContainText('0.001');
    await expect(pay).not.toContainText('0.05');
    await shot(page, 'r5-v15-one-unit');
    await completePurchase(page);
    await shot(page, 'r5-v15-bought-one');
  } finally {
    await context.close();
  }
  expect(await erc1155Balance(addressOf(buyer), tokenId)).toBe(1n);
  await waitFor('the order book to show 49 units left', async () => {
    const [row] = sql(
      `select convert_from(a.available_amount, 'utf8') from seaport_order_asset a join seaport_order o on o.id = a.seaport_order_id where o.hash = '${order.hash}' and a.item_type = 3`,
    );
    return row?.[0] === '49';
  });
  await cancel(seller, [order], { sync: false });
  await waitFor('the listing to be cancelled', async () => !orderRow(order.hash)?.isFillable);
});

test('(a) a listing that became cheaper than clicked: shown, no acceptance needed, bought at the new price', async ({ browser }) => {
  const tokenId = await freshErc1155(addressOf(seller), 5n);
  const order = await listErc1155(tokenId, 5, '0.001');
  const { page, context } = await openAs(browser, asBuyer, erc1155Url(tokenId));
  try {
    // the listings tab shows 0.002 for the order that now charges 0.001
    await page.route('**/v3/orders?*', async (route: Route) => {
      const url = new URL(route.request().url());
      if (
        route.request().method() !== 'GET' ||
        url.searchParams.get('hash') ||
        url.searchParams.get('category') !== 'LISTING'
      ) {
        return route.fallback();
      }
      const response = await route.fetch();
      const body = await response.json();
      for (const listed of body.orders ?? []) {
        listed.price = 0.002;
        listed.perPrice = 0.002;
      }
      await route.fulfill({ response, json: body });
    });
    await page.reload();
    await page.getByRole('tab', { name: /^Listings/ }).click();
    const row = page.getByRole('tabpanel').getByRole('button', { name: /^0\.002/ });
    await expect(row).toBeVisible();
    await row.click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByText('Review Purchase Details')).toBeVisible();
    const dropped = dialog.getByRole('alert').filter({ hasText: 'The price dropped since you clicked' });
    await expect(dropped).toBeVisible();
    await expect(dropped).toContainText('0.002');
    await expect(dropped).toContainText('0.001');
    await expect(dialog.getByRole('button', { name: 'Accept new price' })).toHaveCount(0);
    await expect(dialog.getByText('The price changed since you clicked')).toHaveCount(0);
    await expect(dialog.getByRole('button', { name: 'Continue' })).toBeEnabled();
    await expect(dialog.getByText('You will pay').locator('..')).toContainText('0.001');
    await shot(page, 'r5-a-cheaper-shown');
    await completePurchase(page);
    await shot(page, 'r5-a-cheaper-bought');
  } finally {
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await context.close();
  }
  expect(await erc1155Balance(addressOf(buyer), tokenId)).toBe(1n);
  await cancel(seller, [order], { sync: false });
  await waitFor('the listing to be cancelled', async () => !orderRow(order.hash)?.isFillable);
});

test('V20: the creator-fee dialog saves with a legacy http:// logo stored', async ({ browser }) => {
  const asset = await apiClient.assets.getAsset(assetId(43));
  const slug = asset.collectionSlug;
  const owner = asset.collectionOwnerAddress as `0x${string}`;
  if (!/^[a-z0-9:]+$/i.test(slug)) throw new Error(`unexpected slug ${slug}`);
  await testClient.setCode({ address: owner, bytecode: ALWAYS_VALID_ERC1271 });
  const legacyLogo = 'http://legacy.example/logo.png';
  // the stored value as an SQL literal: NULL, '' (the e2e suite's update
  // route test stores an empty string, which psql prints as an empty line)
  // or the text, restored as found
  const [[storedLogo]] = sql(`select quote_nullable(logo_image_url) from collections where slug = '${slug}'`);
  const ownerApi = await signInApiClient(owner, async () => `0x${'11'.repeat(65)}`);
  const feeOff = { slug, isCreatorFee: false, creatorFee: 0, creatorFeeAddress: null };

  sql(`update collections set logo_image_url = '${legacyLogo}' where slug = '${slug}'`);
  const { page, context } = await openAs(browser, { kind: 'contract', address: owner }, `/collections/${slug}`);
  try {
    // what the dialog used to send — the GET values of the other fields with
    // the fee — is refused because of the stored logo (the finding)
    const collection = await apiClient.collections.getCollection(slug);
    await expect(
      ownerApi.collections.updateCollection({
        ...collection,
        logoImageUrl: legacyLogo,
        isCreatorFee: true,
        creatorFee: 2,
        creatorFeeAddress: addressOf(creator),
      } as Parameters<typeof ownerApi.collections.updateCollection>[0]),
    ).rejects.toThrow();

    await page.getByRole('button', { name: /^0x[0-9a-fA-F]{4}\.\.\./ }).first().click();
    const walletDialog = page.getByRole('dialog');
    await walletDialog.getByRole('button', { name: 'Sign in' }).click();
    await expect(walletDialog.getByText(/Signed in as/)).toBeVisible();
    await page.keyboard.press('Escape');

    await page.getByRole('button', { name: 'Creator fee' }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByRole('heading', { name: 'Creator Fee' })).toBeVisible();
    const toggle = dialog.getByRole('switch');
    if ((await toggle.getAttribute('aria-checked')) !== 'true') await toggle.click();
    await dialog.getByLabel('Recipient address').fill(addressOf(creator));
    await dialog.getByLabel('Fee (%)').fill('2');
    const put = page.waitForRequest(
      (request) => request.method() === 'PUT' && request.url().includes('/v3/collections/'),
    );
    await dialog.getByRole('button', { name: 'Save' }).click();
    // the body: the three fee fields, nothing else
    expect(Object.keys((await put).postDataJSON()).sort()).toEqual(
      ['creatorFee', 'creatorFeeAddress', 'isCreatorFee'],
    );
    await expect(page.getByText('Creator fee saved').first()).toBeVisible();
    await shot(page, 'r5-v20-fee-saved-legacy-logo');
    const saved = await apiClient.collections.getCollection(slug);
    expect(saved.isCreatorFee).toBe(true);
    expect(Number(saved.creatorFee)).toBe(2);
    // the stored logo is untouched (the server keeps what the body does not carry)
    expect(sql(`select logo_image_url from collections where slug = '${slug}'`)[0][0]).toBe(legacyLogo);
  } finally {
    await context.close();
    await ownerApi.collections.updateCollection(feeOff);
    sql(`update collections set logo_image_url = ${storedLogo} where slug = '${slug}'`);
    await waitFor('the asset API to show no creator fee', async () => {
      const a = await apiClient.assets.getAsset(assetId(43));
      return a.collectionIsCreatorFee === false && Number(a.collectionCreatorFee) === 0;
    });
  }
});

test('(b) ERC-1155 transfer: quantity 1 by default, at most what is held, moves what was typed', async ({ browser }) => {
  const tokenId = await freshErc1155(holder, 5n);
  const { collectionSlug } = await apiClient.assets.getAsset(assetId(tokenId, ERC1155));
  const buyerBefore = await erc1155Balance(addressOf(buyer), tokenId);
  // the user page lists what the order book knows the holder owns
  await waitFor('the API to list the minted units under the holder', async () =>
    (await apiOwners(tokenId, ERC1155)).some((o) => lower(o.address) === lower(holder)),
  );
  const search = encodeURIComponent(JSON.stringify({ collection: { slug: collectionSlug } }));
  const { page, context } = await openAs(
    browser,
    { kind: 'mnemonic', addressIndex: HOLDER_INDEX },
    `/users/${holder}?search=${search}`,
  );
  try {
    const card = page.locator(`[data-testid="asset-card"][data-token-id="${tokenId}"]`);
    await expect(card).toBeVisible().catch(async (error) => {
      await shot(page, 'r5-b-user-page-FAILED');
      throw error;
    });
    await card.hover();
    // Missing artwork can put a refresh button before the selection control.
    const select = card.getByRole('button', { name: `Select #${tokenId}`, exact: true });
    await select.click();
    await expect(select).toHaveAttribute('aria-pressed', 'true');
    await page.getByRole('button', { name: 'Transfer', exact: true }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByText('Create Transfer')).toBeVisible();
    const quantity = dialog.getByLabel(`Quantity of #${tokenId}`);
    await expect(quantity).toHaveValue('1');
    await expect(dialog.getByRole('button', { name: 'max 5' })).toBeVisible();
    // more than held is kept at what is held
    await quantity.fill('9');
    await quantity.blur();
    await expect(quantity).toHaveValue('5');
    await quantity.fill('3');
    await quantity.blur();
    await expect(quantity).toHaveValue('3');
    await dialog.getByPlaceholder('Enter recipient address').fill(addressOf(buyer));
    await dialog.getByLabel(/I understand this action is irreversible/).check();
    await shot(page, 'r5-b-transfer-quantity');
    await dialog.getByRole('button', { name: 'Transfer', exact: true }).click();
    await expect(dialog.getByText('Submit Transfer')).toBeVisible();
    const approve = dialog.getByRole('button', { name: /^Approve/ });
    const send = dialog.getByRole('button', { name: 'Transfer', exact: true });
    if (await approve.isVisible()) await approve.click();
    await send.click();
    await expect(dialog.getByText('Transfer Completed Successfully')).toBeVisible();
    await shot(page, 'r5-b-transfer-done');
  } finally {
    await context.close();
  }
  expect(await erc1155Balance(holder, tokenId)).toBe(2n);
  expect(await erc1155Balance(addressOf(buyer), tokenId)).toBe(buyerBefore + 3n);
  // and the order book (NFT poller) sees the buyer as a holder
  await waitFor('the API to show the buyer among the holders', async () =>
    (await apiOwners(tokenId, ERC1155)).some((o) => lower(o.address) === lower(addressOf(buyer))),
  );
});
