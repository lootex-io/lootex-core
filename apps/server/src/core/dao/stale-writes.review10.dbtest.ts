import { QueryTypes } from 'sequelize';
import { Sequelize } from 'sequelize-typescript';
import { ethers } from 'ethers';
import {
  Asset,
  AssetAsEthAccount,
  AssetExtra,
  Blockchain,
  Collection,
  SeaportOrder,
  SeaportOrderAsset,
  SeaportOrderHistory,
} from '@/model/entities';
import { AssetExtraDao } from '@/core/dao/asset-extra-dao';
import { SeaportOrderHistoryDao } from '@/core/dao/seaport-order-history-dao';
import { PollerDeadLetterDao } from '@/core/dao/poller-dead-letter-dao';
import { TransientError } from '@/common/utils/poller-retry';
import { connectTestDb, deleteOrders, findUnusedAsset, insertListing } from '@/test-support/db';
import { OrderStateService, REVALIDATE_DEAD_LETTER } from '@/core/order-state/order-state.service';
import { DecisionReadAt, namedBlock } from '@/core/order-state/read-at';
import { EventPollerNftTransferService } from '@/microservice/event-poller-nft-transfer/event-poller-nft-transfer.service';
import { AssetService } from '@/api/v3/asset/asset.service';
import { AssetDao } from './asset-dao';

declare const describe: any, it: any, expect: any, beforeAll: any, afterAll: any, beforeEach: any, afterEach: any;

const ZERO = ethers.constants.AddressZero;
const A = `0x${'a1'.repeat(20)}`;
const B = `0x${'b2'.repeat(20)}`;
const silent = { debug: () => undefined, log: () => undefined, warn: () => undefined, error: () => undefined };

/**
 * Review 10 against Postgres, one deterministic interleaving each. The
 * invariant (S61 / S62): a write derived from an OLDER or UNKNOWN-AGE
 * observation never overrides or erases a NEWER chain-derived fact.
 *
 *  T1  a burned ERC-721 (ownerOf reverts) keeps its former owner: as found a
 *      reverting read came back with block 0 (dropped against any stored
 *      read block), and after a shallow reorg (stored read block above the
 *      poller's head) the poller's trusted burn was dropped and the event
 *      still marked done (Redis de-dup key).
 *  T2  the Seaport poller's retry of an order resolved its
 *      'order-revalidate' row after the NFT poller (another lock) had
 *      deferred / recorded it again at a newer block: the newer deferral
 *      was erased, the order stayed active.
 *  T3  the provider wallet refresh deleted, by the ids it recorded at its
 *      start, an owner row the NFT poller had since rewritten in place
 *      (another owner, a chain read block), or one a lagging provider did
 *      not list although the chain says the wallet owns the token.
 * Models: specs/AssetOwnership.tla (revertBlock, readAtStored,
 * provDeleteGuard), specs/PollerProgress.tla (resolveAtRead, failGreatest).
 */
describe('review 10: older / unknown-age writes never override a newer chain fact (Postgres)', () => {
  let sequelize: Sequelize;
  let orderState: OrderStateService;
  let dao: AssetDao;
  let deadLetters: PollerDeadLetterDao;
  let token: { assetId: string; contractId: string; contractAddress: string; tokenId: string; chainId: number };
  let saved: Record<string, unknown>[] = [];
  // the node: its head; ownerOf of the token reverts (burned)
  let nodeHead = 0;
  const rederived: string[] = [];
  const createdOrders: string[] = [];

  const ownerRow = async () =>
    (await sequelize.query(
      `SELECT id::text AS id, owner_address AS owner, owner_read_block::int AS block
         FROM asset_as_eth_account WHERE asset_id = :assetId`,
      { replacements: { assetId: token.assetId }, type: QueryTypes.SELECT },
    )) as { id: string; owner: string; block: number | null }[];
  const deadLetter = async (orderId: string) =>
    ((await sequelize.query(
      `SELECT status, block_number::int AS block FROM poller_dead_letter
        WHERE poller = :poller AND event_key = :orderId`,
      { replacements: { poller: REVALIDATE_DEAD_LETTER, orderId }, type: QueryTypes.SELECT },
    )) as { status: string; block: number }[])[0];

  beforeAll(async () => {
    sequelize = await connectTestDb();
    const assetExtraDao = new AssetExtraDao(
      Asset,
      AssetAsEthAccount,
      AssetExtra,
      Blockchain,
      Collection,
      SeaportOrder,
      SeaportOrderAsset,
      sequelize,
    );
    deadLetters = new PollerDeadLetterDao(sequelize);
    orderState = new OrderStateService(
      SeaportOrder,
      SeaportOrderAsset,
      SeaportOrderHistory,
      sequelize,
      null,
      assetExtraDao,
      new SeaportOrderHistoryDao(SeaportOrderHistory),
      { delCache: async () => true, setIfAbsent: async () => true, getCache: async () => ({ price: '2000' }) } as any,
      deadLetters,
    );
    (orderState as any).logger = silent;
    orderState.observedBlock = async () => 0;
    // a node at `nodeHead`: behind the required block -> transient (as the
    // real openReadSession); every eth_call reverts (the token is burned)
    orderState.openReadSession = (async (_chainId: number, at: DecisionReadAt, floor?: number | null) => {
      const required = Math.max(namedBlock(at), Number(floor ?? 0));
      if (nodeHead < required) {
        throw new TransientError(`RPC node is behind: at block ${nodeHead}, the read must be valid for block ${required}`);
      }
      return {
        block: nodeHead,
        call: async () => {
          throw Object.assign(new Error('execution reverted'), { code: 3 });
        },
        blockTimestamp: async () => Math.floor(Date.now() / 1000),
      };
    }) as any;
    // review 11 U1: a burn re-derives the token's listings (no longer
    // invalidateListingsOfAsset, which closed them without a read)
    orderState.revalidateListingsOfAsset = (async (assetId: string) => {
      rederived.push(assetId);
      return { failed: [] };
    }) as any;

    dao = Object.create(AssetDao.prototype) as AssetDao;
    (dao as any).assetRepository = Asset;
    (dao as any).assetAsEthAccountRepository = AssetAsEthAccount;
    (dao as any).orderStateService = orderState;
    (dao as any).logger = silent;

    const [row] = (await sequelize.query(
      `SELECT a.id AS "assetId", a.contract_id AS "contractId", a.token_id AS "tokenId", a.chain_id AS "chainId",
              convert_from(c.address, 'utf8') AS "contractAddress"
         FROM asset a JOIN contract c ON c.id = a.contract_id
        WHERE upper(c.schema_name) = 'ERC721'
          AND NOT EXISTS (SELECT 1 FROM seaport_order_asset soa WHERE soa.asset_id = a.id)
        ORDER BY a.token_id DESC LIMIT 1`,
      { type: QueryTypes.SELECT },
    )) as (typeof token)[];
    if (!row) throw new Error('no ERC-721 asset without orders (run against the e2e stack)');
    token = row;
    saved = (await sequelize.query(`SELECT * FROM asset_as_eth_account WHERE asset_id = :assetId`, {
      replacements: { assetId: token.assetId },
      type: QueryTypes.SELECT,
    })) as Record<string, unknown>[];
  });

  // the token starts without an owner row (its own row is restored afterAll)
  beforeEach(async () => {
    await sequelize.query(`DELETE FROM asset_as_eth_account WHERE asset_id = :assetId`, {
      replacements: { assetId: token.assetId },
    });
  });

  afterEach(async () => {
    await sequelize.query(`DELETE FROM asset_as_eth_account WHERE asset_id = :assetId`, {
      replacements: { assetId: token.assetId },
    });
    const ids = createdOrders.splice(0);
    if (ids.length > 0) {
      await sequelize.query(`DELETE FROM poller_dead_letter WHERE poller = :poller AND event_key IN (:ids)`, {
        replacements: { poller: REVALIDATE_DEAD_LETTER, ids },
      });
      await deleteOrders(sequelize, ids);
    }
    rederived.splice(0);
  });

  afterAll(async () => {
    for (const row of saved) {
      await sequelize.query(
        `INSERT INTO asset_as_eth_account (id, asset_id, quantity, owner_address, contract_id, owner_read_block, created_at, updated_at)
         VALUES (:id, :asset_id, :quantity, :owner_address, :contract_id, :owner_read_block, :created_at, :updated_at)`,
        { replacements: row },
      );
    }
    await sequelize.close();
  });

  const syncTarget = () => ({
    contractAddress: token.contractAddress,
    tokenId: token.tokenId,
    chainId: `${token.chainId}` as any,
    fromAddress: undefined as string | undefined,
    toAddress: undefined as string | undefined,
  });

  it('T1: an ownership sync without the poller head records a burn (revert valid for the session head, never block 0)', async () => {
    // the owner A was read from chain at block 100; the token is then burned
    expect(await dao.replaceErc721Owner(token.assetId, A, token.contractId, 100)).toBe(true);
    nodeHead = 150;
    // PUT asset sync / the import of a transfer / the range sync's "row
    // disagrees" path: syncOwnershipFromChain without atLeastBlock
    expect(await dao.syncOwnershipFromChain(syncTarget())).toBe(true);
    const rows = await ownerRow();
    console.log(`T1 sync without head: owner rows ${JSON.stringify(rows)}`);
    expect(rows).toEqual([{ id: rows[0].id, owner: ZERO, block: 150 }]);
    expect(rederived).toEqual([token.assetId]);
  });

  it('T1 (shallow reorg): the poller burn with a stored read block above its head is retried until applied, never marked done unapplied', async () => {
    // A read at block 300 on a branch a reorg then removed; the burn is in
    // block 240 of the new branch; the poller read its logs up to 250
    expect(await dao.replaceErc721Owner(token.assetId, A, token.contractId, 300)).toBe(true);
    const keys = new Map<string, number>();
    const poller = Object.create(EventPollerNftTransferService.prototype) as EventPollerNftTransferService;
    (poller as any).assetDao = dao;
    (poller as any).logger = silent;
    (poller as any).cacheService = {
      getCache: async (key: string) => keys.get(key) ?? null,
      setCache: async (key: string, value: number) => {
        keys.set(key, value);
      },
    };
    const target = {
      ...syncTarget(),
      fromAddress: A,
      toAddress: ZERO,
      blockNumber: 240,
      isErc721Burn: true,
    } as any;
    // the node is at 260: below the stored read block 300
    nodeHead = 260;
    const first = await poller.applyTransfer(target, 250).then(
      () => 'applied',
      (error) => `threw: ${error?.message}`,
    );
    const afterFirst = await ownerRow();
    console.log(`T1 reorg: first attempt -> ${first}; owner rows ${JSON.stringify(afterFirst)}; de-dup keys ${keys.size}`);
    // either the burn is applied, or the event is NOT marked done (retried)
    const applied = afterFirst[0]?.owner === ZERO;
    expect(applied || keys.size === 0).toBe(true);
    // the branch is mined past 300: the retry applies the burn
    nodeHead = 310;
    await poller.applyTransfer(target, 250);
    const rows = await ownerRow();
    console.log(`T1 reorg: after the retry owner rows ${JSON.stringify(rows)}`);
    expect(rows).toEqual([{ id: rows[0].id, owner: ZERO, block: 310 }]);
    expect(keys.size).toBe(1);
    expect(rederived.length).toBeGreaterThan(0);
  });

  const retryWith = async (orderId: string, during: () => Promise<unknown>) => {
    const blocks: number[] = [];
    let hook: (() => Promise<unknown>) | undefined = during;
    const realRevalidate = orderState.revalidate;
    orderState.revalidate = (async (_id: string, at: DecisionReadAt) => {
      blocks.push(namedBlock(at));
      // the NFT poller (its own lock) acts while this re-derivation runs:
      // after its chain read, before the resolution
      const h = hook;
      hook = undefined;
      if (h) await h();
      return 'active';
    }) as any;
    try {
      await orderState.retryFailedRevalidations(token.chainId, { orderIds: [orderId] });
    } finally {
      orderState.revalidate = realRevalidate;
    }
    return blocks;
  };

  it('T2: a deferral for a newer block made during the retry is not erased by its resolution', async () => {
    const asset = await findUnusedAsset(sequelize);
    const order = await insertListing(asset);
    createdOrders.push(order.id);
    const event = (blockNumber: number) => ({
      key: order.id,
      blockNumber,
      payload: { orderId: order.id },
      item: order.id,
    });
    await deadLetters.defer(REVALIDATE_DEAD_LETTER, token.chainId, event(100));
    const read = await retryWith(order.id, () => deadLetters.defer(REVALIDATE_DEAD_LETTER, token.chainId, event(200)));
    const row = await deadLetter(order.id);
    console.log(`T2 defer race: re-derived at ${read}; row ${JSON.stringify(row)}`);
    expect(read).toEqual([100]);
    expect(row).toEqual({ status: 'retrying', block: 200 });
    // the next retry re-derives at block 200 and resolves
    const again = await retryWith(order.id, async () => undefined);
    expect(again).toEqual([200]);
    expect(await deadLetter(order.id)).toEqual({ status: 'resolved', block: 200 });
  });

  it('T2: a failure recorded for a newer block during the retry advances the row and survives its resolution', async () => {
    const asset = await findUnusedAsset(sequelize);
    const order = await insertListing(asset);
    createdOrders.push(order.id);
    await deadLetters.defer(REVALIDATE_DEAD_LETTER, token.chainId, {
      key: order.id,
      blockNumber: 100,
      payload: { orderId: order.id },
      item: order.id,
    });
    await retryWith(order.id, () =>
      orderState.recordRevalidationFailure(order.id, new TransientError('node behind'), { blockNumber: 200 }),
    );
    const row = await deadLetter(order.id);
    console.log(`T2 failure race: row ${JSON.stringify(row)}`);
    expect(row).toEqual({ status: 'retrying', block: 200 });
  });

  const providerRefresh = (between: () => Promise<unknown>) => {
    const service = Object.create(AssetService.prototype) as AssetService;
    (service as any).logger = silent;
    (service as any).assetAsEthAccountRepository = AssetAsEthAccount;
    (service as any).blockchainRepository = { findOne: async () => ({ chainId: token.chainId }) };
    (service as any).assetDao = dao;
    (service as any).gatewayService = {
      hasNftApi: () => true,
      // the provider lists nothing for the wallet (it no longer owns the
      // token, or it lags); the NFT poller writes meanwhile
      getNftsByOwner: async (_chainId: unknown, _owner: string, _limit: number, onPage: (page: number, nfts: unknown[]) => Promise<void>) => {
        await between();
        await onPage(1, []);
      },
    };
    return service.updateAssetsByQueue({ chainId: `${token.chainId}` as any, ownerAddress: A });
  };

  it('T3: the provider refresh does not delete a row the poller rewrote in place to another owner', async () => {
    // A held it (unknown age: an import); the refresh records that row's id
    expect(await dao.replaceErc721Owner(token.assetId, A, token.contractId, null)).toBe(true);
    // ... meanwhile the poller rewrites the same row to B, read at block 300
    await providerRefresh(() => dao.replaceErc721Owner(token.assetId, B, token.contractId, 300));
    const rows = await ownerRow();
    console.log(`T3 in-place rewrite: owner rows ${JSON.stringify(rows)}`);
    expect(rows.map((r) => [r.owner, r.block])).toEqual([[B, 300]]);
  });

  it('T3: a lagging provider does not delete a chain-read owner row of the wallet', async () => {
    expect(await dao.replaceErc721Owner(token.assetId, A, token.contractId, 300)).toBe(true);
    await providerRefresh(async () => undefined);
    const rows = await ownerRow();
    console.log(`T3 lagging provider: owner rows ${JSON.stringify(rows)}`);
    expect(rows.map((r) => [r.owner, r.block])).toEqual([[A, 300]]);
  });

  it('T3 (kept): an unknown-age row of the wallet the provider does not list is still deleted', async () => {
    expect(await dao.replaceErc721Owner(token.assetId, A, token.contractId, null)).toBe(true);
    await providerRefresh(async () => undefined);
    expect(await ownerRow()).toEqual([]);
  });
});
