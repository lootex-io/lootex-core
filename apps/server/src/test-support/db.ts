import { randomBytes, randomUUID } from 'crypto';
import { QueryTypes } from 'sequelize';
import { Sequelize } from 'sequelize-typescript';
import {
  entities,
  SeaportOrder,
  SeaportOrderAsset,
} from '@/model/entities';

/**
 * Connection to a migrated test database for `*.dbtest.ts`
 * (TEST_POSTGRES_*; the defaults are the e2e stack's, see e2e/run.sh).
 */
export const connectTestDb = async () => {
  const sequelize = new Sequelize({
    dialect: 'postgres',
    host: process.env.TEST_POSTGRES_HOST ?? '127.0.0.1',
    port: Number(process.env.TEST_POSTGRES_PORT ?? 15432),
    username: process.env.TEST_POSTGRES_USERNAME ?? 'lootex',
    password: process.env.TEST_POSTGRES_PASSWORD ?? 'lootexpassword',
    database: process.env.TEST_POSTGRES_DATABASE ?? 'dex-mainnet',
    logging: false,
    // as core.module.ts: values are quoted for standard_conforming_strings=on
    dialectOptions: { options: '-c standard_conforming_strings=on' },
    models: entities,
  });
  await sequelize.authenticate();
  return sequelize;
};

const hex = (bytes: number) => `0x${randomBytes(bytes).toString('hex')}`;

/** An asset of the database that no order refers to. */
export const findUnusedAsset = async (sequelize: Sequelize) => {
  const [asset] = (await sequelize.query(
    `SELECT ae.asset_id AS "assetId", a.token_id AS "tokenId",
            convert_from(c.address, 'utf8') AS "contractAddress", a.chain_id AS "chainId"
       FROM asset_extra ae
       JOIN asset a ON a.id = ae.asset_id
       JOIN contract c ON c.id = a.contract_id
      WHERE NOT EXISTS (SELECT 1 FROM seaport_order_asset soa WHERE soa.asset_id = ae.asset_id)
      ORDER BY a.token_id DESC
      LIMIT 1`,
    { type: QueryTypes.SELECT },
  )) as {
    assetId: string;
    tokenId: string;
    contractAddress: string;
    chainId: number;
  }[];
  if (!asset) {
    throw new Error(
      'the test database has no asset without orders (run against the e2e stack)',
    );
  }
  return asset;
};

/** Inserts an active ERC-721 listing of the asset; returns the order row. */
export const insertListing = async (
  asset: { assetId: string; tokenId: string; contractAddress: string; chainId: number },
  options: {
    perPrice?: number;
    endTime?: number;
    startAmount?: string;
    transaction?: any;
  } = {},
) => {
  const now = Math.floor(Date.now() / 1000);
  const order = await SeaportOrder.create(
    {
      id: randomUUID(),
      offerer: hex(20),
      signature: hex(65),
      hash: hex(32),
      category: 'listing',
      orderType: 0,
      startTime: now - 60,
      endTime: options.endTime ?? now + 3600,
      status: 'active',
      isFillable: true,
      isCancelled: false,
      isExpired: false,
      isValidated: false,
      totalOriginalConsiderationItems: 1,
      zone: hex(20),
      zoneHash: hex(32),
      counter: '0',
      conduitKey: hex(32),
      salt: hex(32),
      exchangeAddress: hex(20),
      chainId: asset.chainId,
      price: options.perPrice ?? 1,
      perPrice: options.perPrice ?? 1,
    },
    { transaction: options.transaction },
  );
  await SeaportOrderAsset.create(
    {
      id: randomUUID(),
      seaportOrderId: order.id,
      side: 0,
      itemType: 2,
      // every item of an order stored now carries its signed position;
      // review 7 Y2: an order with an item without it is not offerable
      itemIndex: 0,
      assetId: asset.assetId,
      token: asset.contractAddress,
      identifierOrCriteria: asset.tokenId,
      startAmount: options.startAmount ?? '1',
      endAmount: options.startAmount ?? '1',
      availableAmount: options.startAmount ?? '1',
    },
    { transaction: options.transaction },
  );
  return order;
};

/** Removes the orders a test inserted. */
export const deleteOrders = async (sequelize: Sequelize, orderIds: string[]) => {
  if (orderIds.length === 0) {
    return;
  }
  // review 6 (WD H6): a best-order pointer to a deleted row made a later
  // browser flow show "Not for sale" for a listed token; never leave one
  await sequelize.query(
    `UPDATE asset_extra SET best_listing_order_id = NULL WHERE best_listing_order_id IN (:orderIds)`,
    { replacements: { orderIds } },
  );
  await sequelize.query(
    `UPDATE asset_extra SET best_offer_order_id = NULL WHERE best_offer_order_id IN (:orderIds)`,
    { replacements: { orderIds } },
  );
  await sequelize.query(
    `UPDATE collections SET best_collection_offer_order_id = NULL WHERE best_collection_offer_order_id IN (:orderIds)`,
    { replacements: { orderIds } },
  );
  await sequelize.query(
    `DELETE FROM seaport_order_history WHERE hash IN (SELECT hash FROM seaport_order WHERE id IN (:orderIds))`,
    { replacements: { orderIds } },
  );
  await sequelize.query(
    `DELETE FROM seaport_order_asset WHERE seaport_order_id IN (:orderIds)`,
    { replacements: { orderIds } },
  );
  await sequelize.query(`DELETE FROM seaport_order WHERE id IN (:orderIds)`, {
    replacements: { orderIds },
  });
};

export const storedBestListingId = async (
  sequelize: Sequelize,
  assetId: string,
): Promise<string | null> => {
  const [row] = (await sequelize.query(
    `SELECT best_listing_order_id AS id FROM asset_extra WHERE asset_id = :assetId`,
    { replacements: { assetId }, type: QueryTypes.SELECT },
  )) as { id: string | null }[];
  return row?.id ?? null;
};

export const sleep = (ms: number) =>
  new Promise((resolve) => setTimeout(resolve, ms));
