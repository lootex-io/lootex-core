/**
 * Review 8, Z13: a collection whose STORED creator fee recipient is refused
 * (decision 49 / 58: the exchange, a currency or the collection's own
 * contract) can switch its fee OFF from the creator-fee dialog, with the
 * stored address left in the field; switching it ON with that address is
 * refused in the dialog. As found the dialog flagged the stored address and
 * the server refused the full-form body even with the fee off: the owner
 * could not turn a refused fee off from the UI.
 *
 * The start-up job that switches such a fee off and purges the cached
 * answers is covered by `creator-fee-recipient-job` / dbtests; here the
 * stored state is written directly (the fee left ON with a refused
 * recipient: what an install looked like before decision 58 ran) and the
 * cache store is emptied so the page reads it.
 */
import fs from 'node:fs';
import path from 'node:path';
import { type Browser, type Page, expect, test } from '@playwright/test';
import {
  SEAPORT_ADDRESS,
  apiClient,
  assetId,
  compose,
  signInApiClient,
  sql,
  testClient,
} from '../helpers/harness';
import { expectNoResponseProblems, guardResponses } from './response-guard-browser';
import { type WalletSpec, connectWallet, installWallet } from './wallet';

test.describe.configure({ mode: 'serial' });
test.afterEach(() => expectNoResponseProblems());

const screenshotDir = process.env.E2E_SCREENSHOT_DIR as string;
fs.mkdirSync(screenshotDir, { recursive: true });
const shot = (page: Page, name: string) => page.screenshot({ path: path.join(screenshotDir, `${name}.png`) });

const ALWAYS_VALID_ERC1271 = '0x631626ba7e60e01b60005260206000f3';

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

/** the cached asset / collection answers (the cache store; nothing else lives there) */
const emptyCacheStore = () => compose('exec', '-T', 'redis-cache', 'redis-cli', 'FLUSHALL');

test('Z13: a refused stored recipient: the fee is switched OFF from the dialog; ON with it is refused', async ({ browser }) => {
  const asset = await apiClient.assets.getAsset(assetId(43));
  const slug = asset.collectionSlug;
  const owner = asset.collectionOwnerAddress as `0x${string}`;
  if (!/^[a-z0-9:]+$/i.test(slug)) throw new Error(`unexpected slug ${slug}`);
  await testClient.setCode({ address: owner, bytecode: ALWAYS_VALID_ERC1271 });
  const refused = SEAPORT_ADDRESS.toLowerCase();
  // as found, restored at the end (SQL literals)
  const [[fee, on, address]] = sql(
    `select quote_nullable(creator_fee), quote_nullable(is_creator_fee), quote_nullable(creator_fee_address) from collections where slug = '${slug}'`,
  );
  const ownerApi = await signInApiClient(owner, async () => `0x${'11'.repeat(65)}`);

  sql(`update collections set is_creator_fee = true, creator_fee = 2, creator_fee_address = '${refused}' where slug = '${slug}'`);
  emptyCacheStore();
  const { page, context } = await openAs(browser, { kind: 'contract', address: owner }, `/collections/${slug}`);
  try {
    await page.getByRole('button', { name: /^0x[0-9a-fA-F]{4}\.\.\./ }).first().click();
    const walletDialog = page.getByRole('dialog');
    await walletDialog.getByRole('button', { name: 'Sign in' }).click();
    await expect(walletDialog.getByText(/Signed in as/)).toBeVisible();
    await page.keyboard.press('Escape');

    await page.getByRole('button', { name: 'Creator fee' }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByRole('heading', { name: 'Creator Fee' })).toBeVisible();
    const toggle = dialog.getByRole('switch');
    await expect(toggle).toHaveAttribute('aria-checked', 'true');
    await expect(dialog.getByLabel('Recipient address')).toHaveValue(new RegExp(refused, 'i'));

    // switch it off, the refused address left as stored: saves
    await toggle.click();
    await expect(dialog.getByText(/a fee sent there is lost/)).toHaveCount(0);
    await dialog.getByRole('button', { name: 'Save' }).click();
    await expect(page.getByText('Creator fee saved').first()).toBeVisible();
    await shot(page, 'r8-z13-fee-off-refused-recipient');
    expect(sql(`select is_creator_fee::text from collections where slug = '${slug}'`)[0][0]).toBe('false');

    // on again with the same address: refused in the dialog, Save disabled
    await page.getByRole('button', { name: 'Creator fee' }).click();
    const again = page.getByRole('dialog');
    const toggleAgain = again.getByRole('switch');
    if ((await toggleAgain.getAttribute('aria-checked')) !== 'true') await toggleAgain.click();
    await again.getByLabel('Recipient address').fill(refused);
    await again.getByLabel('Fee (%)').fill('2');
    await expect(again.getByText(/a fee sent there is lost/)).toBeVisible();
    await expect(again.getByRole('button', { name: 'Save' })).toBeDisabled();
  } finally {
    await context.close();
    await ownerApi.collections.updateCollection({ slug, isCreatorFee: false, creatorFee: 0, creatorFeeAddress: null });
    sql(`update collections set creator_fee = ${fee}, is_creator_fee = ${on}, creator_fee_address = ${address} where slug = '${slug}'`);
    emptyCacheStore();
  }
});
