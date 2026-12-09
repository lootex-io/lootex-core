import { request as httpRequest } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  COLLECTION,
  activeChain,
  addressOf,
  apiClient,
  apiOwners,
  assetId,
  cancel,
  chainId,
  compose,
  frontendUrl,
  giveNft,
  list,
  makeOffer,
  waitFor,
  wallets,
  wrapEth,
} from '../helpers/harness';
import type { LootexOrder } from '@/sdk/order/types';

const { seller, bidder } = wallets;
const tokenId = 30;

const page = async (path: string) => {
  const response = await fetch(`${frontendUrl}${path}`);
  return { status: response.status, html: await response.text() };
};

/**
 * The pages render their order panels in the browser, so the HTML is checked
 * for a 200 and the server-rendered asset, and the prices through the very
 * API calls the panels make (same parameters as the components).
 */
describe('11. frontend pages that show orders', () => {
  let listing: LootexOrder;
  let offer: LootexOrder;

  beforeAll(async () => {
    await giveNft(tokenId, addressOf(seller));
    await waitFor('the API to show the seller as owner', async () =>
      (await apiOwners(tokenId))[0]?.address?.toLowerCase() ===
        addressOf(seller).toLowerCase(),
    );
    await wrapEth(bidder, '1');
    listing = await list(seller, { tokenId, price: '0.0123' });
    offer = await makeOffer(bidder, { tokenId, price: '0.0045' });
  });

  // AGENTS.md: the suite must run twice on one stack. The panels assert the
  // exact orders of token 30, so this file's own listing and offer must not
  // outlive it (review round 3: a second run saw the first run's offer).
  afterAll(async () => {
    if (listing) await cancel(seller, [listing]);
    if (offer) await cancel(bidder, [offer]);
  });

  it('asset page: 200, listing and offer panels get the right prices', async () => {
    const { status, html } = await page(
      `/assets/${activeChain.shortName}/${COLLECTION}/${tokenId}`,
    );
    expect(status).toBe(200);
    const asset = await apiClient.assets.getAsset(assetId(tokenId));
    expect(html).toContain(asset.assetName);

    // features/asset/use-get-best-listing.ts
    const best = await apiClient.orders.getOrders({
      chainId,
      contractAddress: asset.contractAddress,
      tokenId: asset.assetTokenId,
      category: 'LISTING',
      endTimeGt: Math.floor(Date.now() / 1000),
      sortBy: [
        ['price', 'ASC'],
        ['endTime', 'ASC'],
      ],
      isCancelled: false,
      isFillable: true,
      isExpired: false,
      limit: 1,
      page: 1,
    });
    expect(best.orders).toHaveLength(1);
    expect(best.orders[0].hash).toBe(listing.hash);
    expect(best.orders[0].price).toBe(0.0123);
    expect(best.orders[0].priceSymbol).toBe('ETH');

    // features/asset/listings/index.tsx
    const listings = await apiClient.orders.getOrders({
      chainId,
      contractAddress: asset.contractAddress,
      tokenId: asset.assetTokenId,
      category: 'LISTING',
      offerer: addressOf(seller).toLowerCase() as `0x${string}`,
      isFillable: true,
      isExpired: false,
      isCancelled: false,
      sortBy: [
        ['price', 'ASC'],
        ['endTime', 'ASC'],
      ],
      limit: 10,
      page: 1,
    });
    expect(listings.orders.map((order) => order.hash)).toEqual([listing.hash]);

    // features/asset/use-get-offers.ts
    const offers = await apiClient.orders.getOrders({
      chainId,
      contractAddress: asset.contractAddress,
      tokenId: asset.assetTokenId,
      category: 'OFFER',
      isFillable: true,
      isExpired: false,
      isCancelled: false,
      sortBy: [
        ['perPrice', 'DESC'],
        ['endTime', 'ASC'],
      ],
      limit: 10,
      page: 1,
    } as unknown as Parameters<typeof apiClient.orders.getOrders>[0]);
    expect(offers.orders.map((order) => order.hash)).toEqual([offer.hash]);
    expect(offers.orders[0].price).toBe(0.0045);
    expect(offers.orders[0].priceSymbol).toBe('WETH');

    // features/asset/activity/index.tsx
    const activity = await apiClient.orders.getOrdersHistory({
      contractAddress: asset.contractAddress,
      tokenId: asset.assetTokenId,
      chainId,
      limit: 10,
      page: 1,
    });
    const rows = activity.ordersHistory.map((row) => ({
      category: row.category,
      price: Number(row.price),
      symbol: row.currencySymbol,
    }));
    expect(rows).toContainEqual({ category: 'list', price: 0.0123, symbol: 'ETH' });
    expect(rows).toContainEqual({ category: 'offer', price: 0.0045, symbol: 'WETH' });
  });

  it("user page: 200, the seller's NFT shows its listing, offers made and received", async () => {
    expect((await page(`/users/${addressOf(seller)}`)).status).toBe(200);
    expect((await page(`/users/${addressOf(bidder)}`)).status).toBe(200);

    // features/collection-browser/nfts.tsx with accountAddress
    const owned = await apiClient.explore.assets({
      collectionSlugs: [],
      sortBy: 'bestListPrice',
      isCount: true,
      chainId: chainId.toString(),
      walletAddress: addressOf(seller),
      limit: 20,
      page: 1,
    });
    const item = owned.items.find(
      (asset) => asset.assetTokenId === tokenId.toString(),
    );
    expect(item?.order?.listing?.hash).toBe(listing.hash);
    expect(Number(item?.order?.listing?.price)).toBe(0.0123);
    expect(item?.order?.listing?.priceSymbol).toBe('ETH');

    // features/user-browser/offers/index.tsx: offers made
    const made = await apiClient.orders.getOrders({
      chainId,
      offerer: addressOf(bidder),
      category: 'OFFER',
      isFillable: true,
      isExpired: false,
      isCancelled: false,
      sortBy: [
        ['price', 'DESC'],
        ['endTime', 'ASC'],
      ],
      limit: 10,
      page: 1,
    });
    const mine = made.orders.find((order) => order.hash === offer.hash);
    expect(mine?.price).toBe(0.0045);
    expect(mine?.priceSymbol).toBe('WETH');

    // features/user-browser/offers/index.tsx: offers received
    const received = await apiClient.explore.assets({
      chainId: chainId.toString(),
      walletAddress: addressOf(seller),
      orderStatus: ['offer'],
      limit: 10,
      page: 1,
      isCount: true,
    });
    const receivedItem = received.items.find(
      (asset) => asset.assetTokenId === tokenId.toString(),
    );
    expect(receivedItem?.order?.offer?.hash).toBe(offer.hash);
    expect(Number(receivedItem?.order?.offer?.price)).toBe(0.0045);
  });

  it('collection page: 200, the grid shows the listing price', async () => {
    const asset = await apiClient.assets.getAsset(assetId(tokenId));
    const { status } = await page(
      `/collections/${encodeURIComponent(asset.collectionSlug)}`,
    );
    expect(status).toBe(200);

    // features/collection-browser/nfts.tsx
    const grid = await apiClient.explore.assets({
      collectionSlugs: [asset.collectionSlug],
      sortBy: 'bestListPrice',
      isCount: true,
      chainId: chainId.toString(),
      limit: 20,
      page: 1,
    });
    const item = grid.items.find(
      (entry) => entry.assetTokenId === tokenId.toString(),
    );
    expect(item?.order?.listing?.hash).toBe(listing.hash);
    expect(Number(item?.order?.listing?.price)).toBe(0.0123);
  });
});

/**
 * Review 6, X3: a route value of an SSR page (the URL a visitor typed) must
 * never make the SSR server request another API route. Next.js logs every
 * server-side fetch with its full URL (apps/client/next.config.mjs
 * `logging.fetches.fullUrl`, dev server of the e2e stack); this reads those
 * lines for the window of the requests below and requires that each API
 * request is the page's own route, with the value as ONE segment.
 *
 * Every dynamic route, every payload at every position: plain, encoded and
 * double-encoded dot segments, slashes, query and fragment delimiters,
 * backslashes, NUL. Run under the stack lock (no other browser traffic).
 */
describe('11. X3: SSR route values never reach another API route', () => {
  const PAYLOADS = [
    '%2e%2e',
    '%2E%2E',
    '.%2e',
    '%2e.',
    '..%2Forders%2Fplatform-fee',
    '%2e%2e%2Forders%2Fplatform-fee',
    '%252e%252e%252forders%252fplatform-fee',
    '..%252Forders',
    'x%3Flimit%3D1',
    'x%23y',
    '..%5Corders',
    '%5C..%5Corders',
    '%2Fv3%2Forders',
    'x%00',
    'a%20b',
    '..',
    '.',
  ];
  const API_FETCH = /│ (GET|POST|PUT|DELETE) (https?:\/\/\S+)/;
  /** the API routes an SSR page may request */
  const OWN_ROUTES = [
    /^\/api\/v3\/collections\/[^/?#]+$/,
    /^\/api\/v3\/assets\/[^/?#]+\/[^/?#]+\/[^/?#]+$/,
  ];

  /** GET with the path sent exactly as written (fetch would normalise `%2e%2e` away) */
  const rawStatus = (path: string) =>
    new Promise<number>((resolve, reject) => {
      const url = new URL(frontendUrl);
      const req = httpRequest(
        { host: url.hostname, port: url.port, path, method: 'GET' },
        (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode ?? 0));
        },
      );
      req.on('error', reject);
      req.end();
    });

  const ssrApiRequests = (since: string) =>
    compose('logs', '--no-log-prefix', '--since', since, 'frontend')
      .split('\n')
      .map((line) => API_FETCH.exec(line))
      .filter((m): m is RegExpExecArray => !!m)
      .map((m) => `${m[1]} ${new URL(m[2]).pathname}${new URL(m[2]).search}`);

  it('collection and asset pages: 404 for every payload, and no API request but their own route', async () => {
    const asset = await apiClient.assets.getAsset(assetId(tokenId));
    const valid = {
      slug: encodeURIComponent(asset.collectionSlug),
      chain: activeChain.shortName,
      contract: COLLECTION,
      token: `${tokenId}`,
    };
    const pages: string[] = [];
    for (const bad of PAYLOADS) {
      pages.push(`/collections/${bad}`);
      pages.push(`/assets/${bad}/${valid.contract}/${valid.token}`);
      pages.push(`/assets/${valid.chain}/${bad}/${valid.token}`);
      pages.push(`/assets/${valid.chain}/${valid.contract}/${bad}`);
    }
    // the combinations that name another route after URL normalisation
    pages.push('/assets/%2e%2e/orders/platform-fee');
    pages.push('/assets/%2e%2e/%2e%2e/orders');
    pages.push(`/assets/${valid.chain}/%2e%2e/%2e%2e`);

    const since = new Date(Date.now() - 1000).toISOString();
    const statuses: string[] = [];
    for (const path of pages) {
      const status = await rawStatus(path);
      if (status !== 404) statuses.push(`${path} -> ${status}`);
    }
    // the logging works: the valid pages are requested through their own route
    expect(await rawStatus(`/collections/${valid.slug}`)).toBe(200);
    expect(await rawStatus(`/assets/${valid.chain}/${valid.contract}/${valid.token}`)).toBe(
      200,
    );
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const requests = ssrApiRequests(since);

    expect(statuses, 'every invalid route value is a 404 (not a 500, not a page)').toEqual([]);
    expect(
      requests.filter(
        (request) =>
          !request.startsWith('GET ') ||
          request.includes('?') ||
          !OWN_ROUTES.some((route) => route.test(request.slice(4))),
      ),
      'an SSR page requested another API route',
    ).toEqual([]);
    // the valid ones, and nothing for the invalid ones (refused before any request)
    expect(requests).toContain(
      `GET /api/v3/collections/${encodeURIComponent(asset.collectionSlug)}`,
    );
    expect(requests).toContain(
      `GET /api/v3/assets/${valid.chain}/${valid.contract}/${valid.token}`,
    );
    expect(
      requests.filter((request) => /%2e|%2f|%5c|%25|\.\./i.test(request)),
    ).toEqual([]);
  });
});
