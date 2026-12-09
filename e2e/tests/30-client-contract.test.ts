import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  CLIENT_REQUESTS,
  type ContractFixtures,
  type EndpointName,
  type Sample,
} from '@/api-contract/client-requests';
import { type ApiClient, createApiClient } from '@/sdk/api/api-client';
import {
  COLLECTION,
  ERC721_BURNABLE,
  SEAPORT_ADDRESS,
  activeChain,
  addressOf,
  apiClient,
  assetId,
  burnErc721,
  chainId,
  erc721BurnableAbi,
  list,
  listMany,
  lootex,
  marketplace,
  publicClient,
  signedIn,
  sql,
  wallets,
} from '../helpers/harness';

/**
 * Review 5, GAP 1a / V3: every request the client's API layer can send, with
 * representative valid values, is accepted by the real server.
 *
 * The requests are not written here: they are
 * apps/client/src/api-contract/client-requests.ts, which has samples for
 * every endpoint function of `createApiClient` (type-checked, and checked
 * below at run time) and builds the UI's queries with the builders the
 * components call, over every option of their source constants (sorts,
 * statuses, tabs, time ranges, categories). A new endpoint, option or filter
 * is sent here without anybody editing this file.
 *
 * Each sample must answer 2xx, or the status its `expect` documents (e.g. 403
 * for editing a collection one does not own). A 400 here means the server
 * refuses something the client legitimately sends: the grid / modal of that
 * request is broken.
 *
 * Fixtures: fresh tokens of the burnable ERC-721 fixture (listed, then
 * burned in afterAll), the `stranger` wallet signed in; nothing else is
 * changed (`updateMe` writes the stranger's own profile).
 */
const seller = wallets.seller;
const me = wallets.stranger;
const NOBODY = '0x00000000000000000000000000000000000c3c3c';

const mint = async (to: `0x${string}`) => {
  const tokenId = BigInt(1 + Math.floor(Math.random() * 2 ** 31));
  const hash = await wallets.stranger.writeContract({
    address: ERC721_BURNABLE,
    abi: erc721BurnableAbi,
    functionName: 'mint',
    args: [to, tokenId],
  });
  await publicClient.waitForTransactionReceipt({ hash });
  return { tokenId, hash };
};

const minted: bigint[] = [];
let legacyTokenId: bigint;
let fx: ContractFixtures;
let signedInApi: ApiClient;

const sendSample = async (sample: Sample) => {
  const api = sample.as === 'signedIn' ? signedInApi : apiClient;
  try {
    const answer = await sample.send(api, fx);
    // a 2xx whose content is not what the client relies on (review 6: the
    // default pagination) is a failure too
    const problem = sample.check?.(answer);
    return problem ? { status: -2, message: problem } : { status: 200, message: '' };
  } catch (error) {
    const e = error as { status?: number; message?: string };
    return { status: Number(e.status ?? -1), message: String(e.message ?? error) };
  }
};

describe('30. client contract: the server accepts every request the client can send', () => {
  beforeAll(async () => {
    // the SDK's request() logs every refused request; the assertions say it
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const first = await mint(addressOf(seller));
    // one after another: one sender, one nonce at a time
    const more = [await mint(addressOf(seller)), await mint(addressOf(seller))];
    const last = await mint(addressOf(seller));
    // review 8, Z3: the token of the null-parameters order
    const legacy = await mint(addressOf(seller));
    legacyTokenId = legacy.tokenId;
    minted.push(first.tokenId, ...more.map((m) => m.tokenId), last.tokenId, legacy.tokenId);
    const listing = await list(seller, {
      tokenId: first.tokenId,
      contract: ERC721_BURNABLE,
      price: '0.015',
    });

    signedInApi = await signedIn(me);
    const account = await signedInApi.auth.me();

    const slug = `${activeChain.shortName}:${COLLECTION}`;
    const traits = await apiClient.collections
      .getTraits({ collectionSlug: slug })
      .catch(() => ({ traits: {} }));
    const [traitType, values] = Object.entries(traits.traits ?? {})[0] ?? [
      'Background',
      { Blue: 1 },
    ];

    fx = {
      chainId,
      collection: COLLECTION,
      slug,
      tokenId: '1',
      assetId: assetId(1),
      unusedContractId: `${activeChain.shortName}/${NOBODY}`,
      exchangeAddress: SEAPORT_ADDRESS.toLowerCase() as `0x${string}`,
      wallet: addressOf(me),
      username: account.username,
      listingHash: listing.hash,
      txHash: first.hash,
      trait: { traitType, value: Object.keys(values)[0] ?? 'Blue' },
      listOne: () =>
        list(seller, { tokenId: more[0].tokenId, contract: ERC721_BURNABLE, price: '0.02' }),
      listMany: () =>
        listMany(seller, [
          { tokenId: more[1].tokenId, contract: ERC721_BURNABLE, price: '0.25' },
          { tokenId: last.tokenId, contract: ERC721_BURNABLE, price: '1.5' },
        ]),
      signIn: async (api) => {
        const address = addressOf(me);
        const { challenge } = await api.auth.getChallenge({ address });
        const signature = await me.signMessage({ message: challenge });
        return api.auth.signIn({ address, message: challenge, signature });
      },
    };
  });

  /**
   * Review 8, Z3 / CLASS C(ii): an order whose signed item order is not known
   * (an unrepaired legacy order: an item without `item_index`) is answered
   * with `seaportOrder: null` (review 7). The client's types say so, and the
   * SDK refuses it per order with the reason instead of a TypeError that
   * aborted the whole batch; its cancel offers the counter increment.
   */
  it('a null-parameters order: the API answers seaportOrder null, the SDK refuses it per order', async () => {
    const listing = await list(seller, { tokenId: legacyTokenId, contract: ERC721_BURNABLE, price: '0.03' });
    const id = sql(`SELECT id FROM seaport_order WHERE hash = convert_to('${listing.hash.toLowerCase()}', 'UTF8')`)[0]?.[0];
    expect(id).toBeTruthy();
    const indexes = sql(`SELECT id, item_index FROM seaport_order_asset WHERE seaport_order_id = '${id}'`);
    sql(`UPDATE seaport_order_asset SET item_index = NULL WHERE seaport_order_id = '${id}'`);
    try {
      // not offerable (it is never offered for filling): the maker's
      // "not fillable" list is where it is shown, and cancelled from
      const answer = await apiClient.orders.getOrders({
        chainId,
        hashes: [listing.hash],
        isFillable: false,
      } as Parameters<typeof apiClient.orders.getOrders>[0]);
      const legacyOrder = answer.orders.find((o) => o.hash.toLowerCase() === listing.hash.toLowerCase());
      expect(legacyOrder, 'the order is still listed (by hash)').toBeTruthy();
      if (!legacyOrder) return;
      expect(legacyOrder.seaportOrder).toBeNull();

      const good = await list(seller, { tokenId: minted[0], contract: ERC721_BURNABLE, price: '0.015' }).catch(
        () => undefined,
      );
      const orders = good ? [good, legacyOrder] : [legacyOrder];
      const checks = await marketplace.strictValidateOrders({ chainId, orders });
      expect(checks).toHaveLength(orders.length);
      const refused = checks[orders.length - 1];
      expect(refused.isValid).toBe(false);
      expect(refused.invalidReasons.join(' ')).toMatch(/no Seaport parameters/);

      const cancel = await marketplace.cancelOrders({ chainId, orders: [legacyOrder] });
      expect(cancel.actions).toEqual([]);
      expect(cancel.refused.map((r) => r.order.hash)).toEqual([legacyOrder.hash]);
      expect(cancel.counterIncrement?.explanation).toMatch(/every open listing and offer/);
      // not sent: it would cancel every order of the seller the other scenarios use
      const tx = await cancel.counterIncrement?.buildTransaction();
      expect(tx?.to.toLowerCase()).toBe(SEAPORT_ADDRESS.toLowerCase());
    } finally {
      for (const [rowId, index] of indexes) {
        sql(`UPDATE seaport_order_asset SET item_index = ${index === '' ? 'NULL' : Number(index)} WHERE id = '${rowId}'`);
      }
    }
  });

  afterAll(async () => {
    for (const tokenId of minted) {
      await burnErc721(seller, tokenId).catch(() => undefined);
    }
  });

  it('every endpoint function of the API client has at least one valid sample', () => {
    const api = createApiClient({ client: lootex });
    const endpoints = Object.entries(api)
      .filter(([group]) => group !== 'request')
      .flatMap(([group, fns]) => Object.keys(fns as object).map((fn) => `${group}.${fn}`))
      .sort();
    const covered = Object.entries(CLIENT_REQUESTS)
      .filter(([, samples]) => samples.length > 0)
      .map(([name]) => name)
      .sort();
    expect(covered).toEqual(endpoints);
  });

  // sign-out last: the other signed-in samples use the same session
  const entries = (Object.entries(CLIENT_REQUESTS) as [EndpointName, Sample[]][]).sort(
    ([a], [b]) => Number(a === 'auth.signOut') - Number(b === 'auth.signOut'),
  );
  for (const [name, samples] of entries) {
    for (const sample of samples) {
      const expected = sample.expect?.status ?? 200;
      it(`${name}: ${sample.label} -> ${expected}${sample.expect ? ` (${sample.expect.why})` : ''}`, async () => {
        const { status, message } = await sendSample(sample);
        expect(status, `answered ${status}: ${message}`).toBe(expected);
      });
    }
  }
});
