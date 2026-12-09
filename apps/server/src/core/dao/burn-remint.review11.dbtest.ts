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
import { connectTestDb, deleteOrders, insertListing } from '@/test-support/db';
import { OrderStateService } from '@/core/order-state/order-state.service';
import { DecisionReadAt, namedBlock } from '@/core/order-state/read-at';
import { EventPollerNftTransferService } from '@/microservice/event-poller-nft-transfer/event-poller-nft-transfer.service';
import { AssetDao } from './asset-dao';

declare const describe: any, it: any, expect: any, beforeAll: any, afterAll: any, beforeEach: any, afterEach: any;

const ZERO = ethers.constants.AddressZero;
const A = `0x${'a3'.repeat(20)}`;
const B = `0x${'b4'.repeat(20)}`;
const silent = { debug: () => undefined, log: () => undefined, warn: () => undefined, error: () => undefined };

/**
 * Review 11 U1 against Postgres, one deterministic interleaving each: a
 * whitelisted contract that re-mints burned ids (a bridge, a wrapper).
 * Owner A, burned at block 110, re-minted to B at 120, B lists; the NFT
 * poller applies the burn log late (head 130). As found the burn log was
 * "trusted": the zero address written as valid for the head and EVERY open
 * listing of the token invalidated with no chain read - B's valid listing
 * closed for good; with the re-mint applied first, the zero address won the
 * equal-height tie over B. Now a burn log is applied like any transfer: the
 * owner is read at or past the head and the stored read block, and the
 * listings are re-derived from the chain (the real `revalidate`, against a
 * stubbed node). Model: specs/AssetOwnership.tla "burnRead", O10.
 */
describe('review 11 U1: a late burn log never closes the listing of a re-minted token (Postgres)', () => {
  let sequelize: Sequelize;
  let orderState: OrderStateService;
  let dao: AssetDao;
  let poller: EventPollerNftTransferService;
  let token: { assetId: string; contractId: string; contractAddress: string; tokenId: string; chainId: number };
  let saved: Record<string, unknown>[] = [];
  // the node: its head and ownerOf of the token (null: reverts, burned)
  let nodeHead = 0;
  let chainOwner: string | null = null;
  const createdOrders: string[] = [];
  const keys = new Map<string, number>();

  const ownerRow = async () =>
    (await sequelize.query(
      `SELECT owner_address AS owner, owner_read_block::int AS block
         FROM asset_as_eth_account WHERE asset_id = :assetId`,
      { replacements: { assetId: token.assetId }, type: QueryTypes.SELECT },
    )) as { owner: string; block: number | null }[];
  const statusOf = async (orderId: string) =>
    ((await sequelize.query(`SELECT status FROM seaport_order WHERE id = :orderId`, {
      replacements: { orderId },
      type: QueryTypes.SELECT,
    })) as { status: string }[])[0]?.status;
  const listingBy = async (maker: string) => {
    const order = await insertListing(token);
    createdOrders.push(order.id);
    await sequelize.query(`UPDATE seaport_order SET offerer = convert_to(:maker, 'utf8') WHERE id = :id`, {
      replacements: { maker, id: order.id },
    });
    return order.id;
  };
  const target = (blockNumber: number, burn: boolean) =>
    ({
      contractAddress: token.contractAddress,
      tokenId: token.tokenId,
      chainId: `${token.chainId}`,
      blockNumber,
      ...(burn ? { fromAddress: A, toAddress: ZERO, isErc721Burn: true } : {}),
    }) as any;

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
    orderState = new OrderStateService(
      SeaportOrder,
      SeaportOrderAsset,
      SeaportOrderHistory,
      sequelize,
      null,
      assetExtraDao,
      new SeaportOrderHistoryDao(SeaportOrderHistory),
      { delCache: async () => true, setIfAbsent: async () => true, getCache: async () => ({ price: '2000' }) } as any,
      new PollerDeadLetterDao(sequelize),
    );
    (orderState as any).logger = silent;
    orderState.observedBlock = async () => 0;
    // a node at `nodeHead` (behind the required block: transient, as the
    // real openReadSession); the order is valid on Seaport, approved, counter 0
    orderState.openReadSession = (async (_chainId: number, at: DecisionReadAt, floor?: number | null) => {
      const required = Math.max(namedBlock(at), Number(floor ?? 0));
      if (nodeHead < required) {
        throw new TransientError(`RPC node is behind: at block ${nodeHead}, the read must be valid for block ${required}`);
      }
      return {
        block: nodeHead,
        call: async (_contract: string, _abi: unknown, method: string) => {
          switch (method) {
            case 'ownerOf':
              if (chainOwner === null) throw Object.assign(new Error('execution reverted'), { code: 3 });
              return chainOwner;
            case 'getOrderStatus':
              return {
                isValidated: false,
                isCancelled: false,
                totalFilled: ethers.BigNumber.from(0),
                totalSize: ethers.BigNumber.from(0),
              };
            case 'getCounter':
              return ethers.BigNumber.from(0);
            case 'isApprovedForAll':
              return true;
            default:
              throw new Error(`unexpected read ${method}`);
          }
        },
        blockTimestamp: async () => Math.floor(Date.now() / 1000),
      };
    }) as any;

    dao = Object.create(AssetDao.prototype) as AssetDao;
    (dao as any).assetRepository = Asset;
    (dao as any).assetAsEthAccountRepository = AssetAsEthAccount;
    (dao as any).orderStateService = orderState;
    (dao as any).logger = silent;
    // the metadata import of a (re-)mint: not under test
    (dao as any).syncAssetOnChain = async () => true;

    poller = Object.create(EventPollerNftTransferService.prototype) as EventPollerNftTransferService;
    (poller as any).assetDao = dao;
    (poller as any).logger = silent;
    (poller as any).cacheService = {
      getCache: async (key: string) => keys.get(key) ?? null,
      setCache: async (key: string, value: number) => {
        keys.set(key, value);
      },
    };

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

  // A owns the token, read from chain at block 100
  beforeEach(async () => {
    await sequelize.query(`DELETE FROM asset_as_eth_account WHERE asset_id = :assetId`, {
      replacements: { assetId: token.assetId },
    });
    expect(await dao.replaceErc721Owner(token.assetId, A, token.contractId, 100)).toBe(true);
    keys.clear();
  });

  afterEach(async () => {
    await sequelize.query(`DELETE FROM asset_as_eth_account WHERE asset_id = :assetId`, {
      replacements: { assetId: token.assetId },
    });
    const ids = createdOrders.splice(0);
    if (ids.length > 0) {
      await sequelize.query(`DELETE FROM poller_dead_letter WHERE event_key IN (:ids)`, { replacements: { ids } });
      await deleteOrders(sequelize, ids);
    }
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

  it('log order: burn (110), re-mint to B (120), B lists, the burn log applied at head 130 -> B owns, listing active', async () => {
    chainOwner = B; // burned at 110, re-minted to B at 120
    nodeHead = 130;
    const listing = await listingBy(B); // creation-time checks pass: B owns
    await poller.applyTransfer(target(110, true), 130);
    const afterBurn = { rows: await ownerRow(), status: await statusOf(listing) };
    await poller.applyTransfer(target(120, false), 130);
    const afterMint = { rows: await ownerRow(), status: await statusOf(listing) };
    console.log(`U1 log order: after the burn log ${JSON.stringify(afterBurn)}; after the mint log ${JSON.stringify(afterMint)}`);
    expect(afterBurn).toEqual({ rows: [{ owner: B, block: 130 }], status: 'active' });
    expect(afterMint).toEqual({ rows: [{ owner: B, block: 130 }], status: 'active' });
  });

  it('re-mint applied first, then the burn log at the same head (equal-height tie) -> B owns, listing active', async () => {
    chainOwner = B;
    nodeHead = 130;
    const listing = await listingBy(B);
    await poller.applyTransfer(target(120, false), 130);
    const afterMint = { rows: await ownerRow(), status: await statusOf(listing) };
    // the burn log is retried / requeued after the mint: the state node is
    // exactly at the head the mint was read at
    await poller.applyTransfer(target(110, true), 130, true);
    const afterBurn = { rows: await ownerRow(), status: await statusOf(listing) };
    console.log(`U1 mint first: after the mint log ${JSON.stringify(afterMint)}; after the burn log ${JSON.stringify(afterBurn)}`);
    expect(afterMint).toEqual({ rows: [{ owner: B, block: 130 }], status: 'active' });
    expect(afterBurn).toEqual({ rows: [{ owner: B, block: 130 }], status: 'active' });
  });

  it('plain burn (no re-mint): owner zero at the read block, the former owner A\'s listing invalidated', async () => {
    chainOwner = A;
    nodeHead = 105;
    const listing = await listingBy(A);
    chainOwner = null; // burned at 110
    nodeHead = 130;
    await poller.applyTransfer(target(110, true), 130);
    const after = { rows: await ownerRow(), status: await statusOf(listing) };
    console.log(`U1 plain burn: ${JSON.stringify(after)}`);
    expect(after).toEqual({ rows: [{ owner: ZERO, block: 130 }], status: 'invalidated' });
  });
});
