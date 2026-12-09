import { randomBytes, randomUUID } from 'crypto';
import { ethers } from 'ethers';
import { QueryTypes } from 'sequelize';
import { Sequelize } from 'sequelize-typescript';
import { SeaportOrder, SeaportOrderAsset } from '@/model/entities';
import { connectTestDb, deleteOrders, findUnusedAsset } from '@/test-support/db';
import { ActiveChainConfig } from '@/common/utils/chain.config';
import {
  COLLECTIONS_FLOOR_SQL,
  COLLECTION_FLOOR_SQL,
  floorReplacements,
} from './floor-price';

declare const describe: any, it: any, expect: any, beforeAll: any, afterAll: any, afterEach: any;

/**
 * Product owner 2026-12-08 (floor currency) + decision 8: the collection
 * floor counts only listings paid in the native currency or its wrapped token
 * (ETH and WETH the same unit); a listing in any other ERC-20 takes no part,
 * nor does a shape-failing one (T17). One SQL (core/dao/floor-price.ts).
 */
const hex = (bytes: number) => `0x${randomBytes(bytes).toString('hex')}`;
const NATIVE = '0x0000000000000000000000000000000000000000';
const OTHER_ERC20 = `0x${'e2'.repeat(20)}`;

describe('collection floor: native / wrapped currency only (decision 2026-12-08)', () => {
  let sequelize: Sequelize;
  let asset: Awaited<ReturnType<typeof findUnusedAsset>>;
  let wrapped: string;
  const created: string[] = [];

  /** a listing of the asset at `price` (currency units) paid in `token` */
  const insertListing = async (
    price: number,
    payment: { itemType: 0 | 1; token: string },
    options: { shapeFailing?: boolean } = {},
  ) => {
    const now = Math.floor(Date.now() / 1000);
    const order = await SeaportOrder.create({
      id: randomUUID(),
      offerer: hex(20),
      signature: hex(65),
      hash: hex(32),
      category: 'listing',
      orderType: 0,
      startTime: now - 60,
      endTime: now + 3600,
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
      price,
      perPrice: price,
    } as any);
    created.push(order.id);
    const amount = BigInt(Math.round(price * 1e9)) * 10n ** 9n;
    await SeaportOrderAsset.create({
      id: randomUUID(),
      seaportOrderId: order.id,
      side: 0,
      itemIndex: 0, // review 7 Y2: every stored order carries item_index (offerable-order.ts)
      itemType: 2,
      token: ethers.utils.getAddress(asset.contractAddress),
      identifierOrCriteria: asset.tokenId,
      startAmount: '1',
      endAmount: '1',
      availableAmount: '1',
      assetId: asset.assetId,
    } as any);
    await SeaportOrderAsset.create({
      id: randomUUID(),
      seaportOrderId: order.id,
      side: 1,
      itemIndex: 0, // review 7 Y2: every stored order carries item_index (offerable-order.ts)
      itemType: payment.itemType,
      token: payment.token,
      identifierOrCriteria: '0',
      startAmount: amount.toString(),
      endAmount: amount.toString(),
      availableAmount: amount.toString(),
      recipient: hex(20),
    } as any);
    if (options.shapeFailing) {
      await sequelize.query(`UPDATE seaport_order SET shape_failing = true WHERE id = :id`, {
        replacements: { id: order.id },
      });
    }
    return order;
  };

  const floor = async () => {
    const [row] = (await sequelize.query(COLLECTION_FLOOR_SQL, {
      replacements: {
        ...floorReplacements(),
        chainId: asset.chainId,
        contractAddress: asset.contractAddress.toLowerCase(),
      },
      type: QueryTypes.SELECT,
    })) as { id: string; perPrice: string }[];
    return row;
  };

  beforeAll(async () => {
    sequelize = await connectTestDb();
    asset = await findUnusedAsset(sequelize);
    const [row] = (await sequelize.query(
      `SELECT convert_from(c.address, 'utf8') AS address FROM currency c
         JOIN blockchain b ON b.id = c.blockchain_id
        WHERE b.chain_id = :chainId AND c.is_wrapped LIMIT 1`,
      { replacements: { chainId: ActiveChainConfig.id }, type: QueryTypes.SELECT },
    )) as { address: string }[];
    wrapped = row.address;
  });
  afterEach(async () => {
    await deleteOrders(sequelize, created.splice(0));
  });
  afterAll(() => sequelize.close());

  // far below anything the e2e suite lists, so these are the cheapest listings
  it('a cheaper listing in another ERC-20 does not set the floor', async () => {
    await insertListing(0.000001, { itemType: 1, token: OTHER_ERC20 });
    const eth = await insertListing(0.000002, { itemType: 0, token: NATIVE });
    expect((await floor())?.id).toBe(eth.id);
  });

  it('ETH and WETH are one unit: the cheaper of the two is the floor', async () => {
    await insertListing(0.000003, { itemType: 0, token: NATIVE });
    const weth = await insertListing(0.0000025, { itemType: 1, token: wrapped });
    expect((await floor())?.id).toBe(weth.id);
  });

  it('a shape-failing listing does not set the floor (T17)', async () => {
    await insertListing(0.000001, { itemType: 0, token: NATIVE }, { shapeFailing: true });
    const ok = await insertListing(0.000004, { itemType: 0, token: NATIVE });
    expect((await floor())?.id).toBe(ok.id);
  });

  it('the all-collections query agrees with the one-collection query', async () => {
    await insertListing(0.000001, { itemType: 1, token: OTHER_ERC20 });
    const eth = await insertListing(0.000002, { itemType: 0, token: NATIVE });
    const rows = (await sequelize.query(COLLECTIONS_FLOOR_SQL, {
      replacements: floorReplacements(),
      type: QueryTypes.SELECT,
    })) as { contract_address: string; floor_price: string }[];
    const mine = rows.find((r) => r.contract_address === asset.contractAddress.toLowerCase());
    expect(Number(mine?.floor_price)).toBe(Number(eth.perPrice));
  });
});
