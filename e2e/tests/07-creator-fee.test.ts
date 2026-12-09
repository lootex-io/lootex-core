import { parseEther } from 'viem';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  COLLECTION,
  acceptOffer,
  addressOf,
  apiClient,
  assetId,
  buy,
  ethBalance,
  giveNft,
  list,
  makeOffer,
  orderRow,
  ownerOf,
  signInApiClient,
  signOnly,
  apiBaseUrl,
  chainId,
  SEAPORT_ADDRESS,
  testClient,
  waitFor,
  wallets,
  wethBalance,
  wrapEth,
} from '../helpers/harness';

const { seller, buyer, bidder, creator } = wallets;
const lower = (address: string) => address.toLowerCase();

/** Contract wallet that accepts every ERC-1271 signature: `return 0x1626ba7e`. */
const ALWAYS_VALID_ERC1271 = '0x631626ba7e60e01b60005260206000f3';

/**
 * The product lets the owner of a collection (its contract's `owner()`) set a
 * creator fee through `PUT api/v3/collections/:slug` after a wallet sign-in;
 * the client has no screen for it, but adds the fee to every new order.
 * The collection's real owner cannot sign here, so on the fork its address
 * becomes a contract wallet whose signatures always verify - the off-chain
 * equivalent of `anvil_impersonateAccount`.
 */
describe('7. collection creator fee', () => {
  let slug: string;
  let ownerApi: Awaited<ReturnType<typeof signInApiClient>>;

  /**
   * The body of `PUT collections/:slug`: only the fields the update route
   * declares (CollectionUpdateDTO), taken from the GET answer the way an edit
   * form fills them (review 4, W6 H3.1: the whole GET answer, with keys the
   * route does not declare, is refused once the route takes declared keys
   * only). null becomes '' where the route wants a string.
   */
  const updateFields = async () => {
    const c = (await apiClient.collections.getCollection(slug)) as unknown as Record<string, any>;
    return {
      bannerImageUrl: c.bannerImageUrl ?? '',
      logoImageUrl: c.logoImageUrl ?? '',
      featuredImageUrl: c.featuredImageUrl ?? '',
      ...(c.featuredVideoUrl != null && { featuredVideoUrl: c.featuredVideoUrl }),
      name: c.name ?? '',
      description: c.description ?? '',
      ...(Array.isArray(c.externalLinks) && {
        externalLinks: c.externalLinks.map(
          (l: { name?: string; placeholder?: string; iconName?: string; url?: string }) => ({
            name: l.name,
            placeholder: l.placeholder,
            iconName: l.iconName,
            url: l.url,
          }),
        ),
      }),
      isSensitive: Boolean(c.isSensitive),
      isCreatorFee: Boolean(c.isCreatorFee),
      creatorFee: c.creatorFee ?? undefined,
      ...(c.creatorFeeAddress && { creatorFeeAddress: c.creatorFeeAddress }),
    };
  };

  /**
   * `PUT collections/:slug` through the SDK call the client's dialogs use
   * (`updateCollection`: the slug only in the path, the body reduced to the
   * fields the route declares, `collectionUpdateBody`).
   */
  const putCollection = (
    api: Awaited<ReturnType<typeof signInApiClient>>,
    body: Record<string, unknown>,
  ) =>
    api.collections.updateCollection({ ...body, slug } as any) as unknown as Promise<{
      slug: string;
      creatorFee: string;
      isCreatorFee: boolean;
    }>;

  const setCreatorFee = async (fee: {
    isCreatorFee: boolean;
    creatorFee: number;
  }) => {
    await putCollection(ownerApi, {
      ...(await updateFields()),
      ...fee,
      creatorFeeAddress: addressOf(creator),
    });
    // the asset route caches its collection for a moment
    const visible = await waitFor('the asset API to show the new fee', async () => {
      const asset = await apiClient.assets.getAsset(assetId(16));
      return (
        asset.collectionIsCreatorFee === fee.isCreatorFee &&
        Number(asset.collectionCreatorFee) === fee.creatorFee
      );
    });
    console.log(
      `[scenario 7] creator fee change visible on assets after ${visible.ms}ms`,
    );
  };

  beforeAll(async () => {
    const asset = await apiClient.assets.getAsset(assetId(16));
    slug = asset.collectionSlug;
    const owner = asset.collectionOwnerAddress;
    await testClient.setCode({ address: owner, bytecode: ALWAYS_VALID_ERC1271 });
    ownerApi = await signInApiClient(owner, async () => `0x${'11'.repeat(65)}`);
    await setCreatorFee({ isCreatorFee: true, creatorFee: 5 });
  });

  afterAll(() => setCreatorFee({ isCreatorFee: false, creatorFee: 0 }));

  it('only the collection owner can set it', async () => {
    const strangerApi = await signInApiClient(
      addressOf(wallets.stranger),
      (message) => wallets.stranger.signMessage({ message }),
    );
    await expect(
      putCollection(strangerApi, {
        ...(await updateFields()),
        isCreatorFee: true,
        creatorFee: 10,
        creatorFeeAddress: addressOf(wallets.stranger),
      }),
    ).rejects.toThrow(/not contract owner/);
  });

  it('a listing pays the creator', async () => {
    const tokenId = 16;
    await giveNft(tokenId, addressOf(seller));
    const order = await list(seller, { tokenId, price: '0.04' });
    const fee = order.seaportOrder.parameters.consideration.find(
      (item) => lower(item.recipient) === lower(addressOf(creator)),
    );
    expect(fee?.startAmount).toBe(parseEther('0.002').toString());

    const sellerBefore = await ethBalance(addressOf(seller));
    const creatorBefore = await ethBalance(addressOf(creator));
    await buy(buyer, [order.hash]);

    expect(lower(await ownerOf(tokenId))).toBe(lower(addressOf(buyer)));
    expect((await ethBalance(addressOf(creator))) - creatorBefore).toBe(
      parseEther('0.002'),
    );
    expect((await ethBalance(addressOf(seller))) - sellerBefore).toBe(
      parseEther('0.038'),
    );
    await waitFor('order to be marked filled', async () => {
      const row = orderRow(order.hash);
      return row && !row.isFillable;
    });
  });

  it('a listing without the creator fee is rejected', async () => {
    await giveNft(16, addressOf(seller));
    const { seaportOrder } = await signOnly(seller, 'LISTING', {
      tokenId: 16,
      price: '0.04',
      fees: [],
    });
    const response = await fetch(`${apiBaseUrl}/v3/orders`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(
        {
          ...seaportOrder.parameters,
          signature: seaportOrder.signature,
          hash: seaportOrder.orderHash,
          exchangeAddress: SEAPORT_ADDRESS.toLowerCase(),
          category: 'LISTING',
          chainId: chainId.toString(),
          counter: seaportOrder.parameters.counter.toString(),
        },
        (_, value) => (typeof value === 'bigint' ? value.toString() : value),
      ),
    });
    expect(response.status).toBe(400);
    expect(orderRow(seaportOrder.orderHash)).toBeUndefined();
  });

  // the update route accepts what an edit form fills from the read route
  // (its declared fields, values as the read route returns them) and
  // changes nothing by it
  it('the update route accepts the read route\'s values of its fields', async () => {
    const updated = await putCollection(ownerApi, await updateFields());
    expect(updated.slug).toBe(slug);
    expect(Number(updated.creatorFee)).toBe(5);
    expect(updated.isCreatorFee).toBe(true);
  });

  it('an offer pays the creator', async () => {
    const tokenId = 17;
    await giveNft(tokenId, addressOf(seller));
    await wrapEth(bidder, '1');
    const offer = await makeOffer(bidder, { tokenId, price: '0.04' });

    const sellerBefore = await wethBalance(addressOf(seller));
    const creatorBefore = await wethBalance(addressOf(creator));
    await acceptOffer(seller, offer.hash);

    expect(lower(await ownerOf(tokenId))).toBe(lower(addressOf(bidder)));
    expect((await wethBalance(addressOf(creator))) - creatorBefore).toBe(
      parseEther('0.002'),
    );
    expect((await wethBalance(addressOf(seller))) - sellerBefore).toBe(
      parseEther('0.038'),
    );
  });

  it('switched off again: no creator item, and the listing is still buyable', async () => {
    await setCreatorFee({ isCreatorFee: false, creatorFee: 0 });
    const tokenId = 18;
    await giveNft(tokenId, addressOf(seller));
    // regression: a recipient with a rate of 0 used to add a zero-amount
    // consideration item, which Seaport refuses to fulfil
    const order = await list(seller, { tokenId, price: '0.04' });
    expect(order.seaportOrder.parameters.consideration).toHaveLength(1);
    await buy(buyer, [order.hash]);
    expect(lower(await ownerOf(tokenId))).toBe(lower(addressOf(buyer)));
    expect(COLLECTION).toBe(lower(order.seaportOrder.parameters.offer[0].token));
  });
});
