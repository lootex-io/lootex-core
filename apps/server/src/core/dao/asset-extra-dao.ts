import { Injectable, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/sequelize';
import {
  Asset,
  AssetAsEthAccount,
  AssetExtra,
  Blockchain,
  Collection,
  Contract,
  SeaportOrder,
  SeaportOrderAsset,
} from '@/model/entities';
import { BlockStatus } from '@/model/entities/constant-model';
import { OFFER_NET_PER_UNIT_SQL } from '@/core/order-shape/net-price';
import { OFFERABLE_SO_SQL } from './offerable-order';
import { addressIsSql } from './castable';

/** X8 (review 6): compare the stored token bytes, never decode them */
const TOKEN_IS_CONTRACT_SQL = addressIsSql('soa.token', ':contractAddress');
import { collectionFloorSql, floorReplacements } from './floor-price';
import { QueryTypes } from 'sequelize';
import { Sequelize } from 'sequelize-typescript';

@Injectable()
export class AssetExtraDao {
  protected readonly logger = new Logger(AssetExtraDao.name);

  constructor(
    @InjectModel(Asset)
    private assetRepository: typeof Asset,
    @InjectModel(AssetAsEthAccount)
    private assetAsEthAccountRepository: typeof AssetAsEthAccount,
    @InjectModel(AssetExtra)
    private assetExtraRepository: typeof AssetExtra,
    @InjectModel(Blockchain)
    private blockchainRepository: typeof Blockchain,
    @InjectModel(Collection)
    private collectionRepository: typeof Collection,
    @InjectModel(SeaportOrder)
    private seaportOrderRepository: typeof SeaportOrder,
    @InjectModel(SeaportOrderAsset)
    private seaportOrderAssetRepository: typeof SeaportOrderAsset,

    private readonly sequelizeInstance: Sequelize,
  ) {
    // this.updateAssetExtraBestOrderByAssetId(
    //   // '206ed020-ddcc-48c2-b054-3d3c30b57198',
    //   null,
    //   null,
    //   UpdateAssetOrderCategory.Listing,
    // );
  }

  async createDefaultAssetExtra(
    assetId: string,
    collectionId: string,
    isSpam: boolean = false,
  ) {
    const asset = await this.assetRepository.findOne({
      where: { id: assetId },
      include: [
        {
          model: Contract,
          as: 'Contract',
        },
      ],
    });
    const assetExtra: AssetExtra = await this.assetExtraRepository.create({
      assetId: assetId,
      collectionId: collectionId,
      chainId: asset.chainId,
      contractId: asset.Contract.id,
      assetCreatedAt: asset.createdAt,
      block: isSpam === true ? BlockStatus.BLOCKED : BlockStatus.NORMAL,
    });
    return assetExtra;
  }

  async createBulkAssetExtra(
    values: {
      assetId: string;
      collectionId: string;
      chainId: number;
      contractId: string;
      assetCreatedAt: string;
    }[],
  ) {
    await this.assetExtraRepository.bulkCreate(values);
  }

  async destroy(assetIds: string[]) {
    await this.assetExtraRepository.destroy({
      where: { assetId: assetIds },
    });
  }

  /**
   * Recomputes the asset's best listing and best offer from the orders that
   * exist now. Kept under its old name for the callers that pass a new order
   * or a category; neither is needed: the result only depends on the orders.
   */
  async updateAssetExtraBestOrderByAssetId(
    assetId: string,
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    newOrder?: SeaportOrder,
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    updateCategory?: UpdateAssetOrderCategory,
  ) {
    return this.refreshBestOrders(assetId);
  }

  /**
   * `asset_extra.best_listing_* / best_offer_*` of one asset.
   *
   * The row is locked first and the orders are read by the statement that
   * follows, so two recomputes of one asset can not overwrite each other with
   * an older picture: whichever runs second sees everything the first saw
   * and everything committed since.
   */
  async refreshBestOrders(assetId: string) {
    if (!assetId) {
      return;
    }
    await this.sequelizeInstance.transaction(async (transaction) => {
      await this.sequelizeInstance.query(
        `SELECT id FROM asset_extra WHERE asset_id = :assetId FOR UPDATE`,
        { replacements: { assetId }, transaction },
      );
      await this.sequelizeInstance.query(
        `UPDATE asset_extra ae
            SET best_listing_order_id = l.id,
                best_listing_symbol = COALESCE(l.symbol, ''),
                best_listing_per_price = l.per_price,
                best_listing_platform_type = l.platform_type,
                best_offer_order_id = o.id,
                best_offer_symbol = COALESCE(o.symbol, ''),
                best_offer_per_price = o.per_price,
                best_offer_platform_type = o.platform_type
           FROM (SELECT 1) AS one
           LEFT JOIN LATERAL (
             ${BEST_ORDER_SELECT}
             WHERE soa.asset_id = :assetId AND ${BEST_LISTING_WHERE}
             ORDER BY ${BEST_LISTING_ORDER}
             LIMIT 1
           ) l ON true
           LEFT JOIN LATERAL (
             ${BEST_ORDER_SELECT}
             WHERE soa.asset_id = :assetId AND ${BEST_OFFER_WHERE}
             ORDER BY ${BEST_OFFER_ORDER}
             LIMIT 1
           ) o ON true
          WHERE ae.asset_id = :assetId`,
        {
          replacements: { assetId, now: Math.floor(Date.now() / 1000) },
          transaction,
        },
      );
    });
  }

  /**
   * The collection's floor listing: THE floor definition of
   * core/dao/floor-price.ts (decision 8; native currency / wrapped token
   * only, product owner 2026-12-08).
   */
  async findCollectionBestListingId(
    contractAddress: string,
    chainId: string | number,
  ): Promise<string | undefined> {
    const rows = (await this.sequelizeInstance.query(collectionFloorSql(), {
      replacements: {
        ...floorReplacements(),
        chainId: +chainId,
        contractAddress: `${contractAddress}`.toLowerCase(),
      },
      type: QueryTypes.SELECT,
    })) as { id: string }[];
    return rows[0]?.id;
  }

  /** The highest offer for a single token of the collection (not collection offers). */
  async findCollectionBestOfferId(
    contractAddress: string,
    chainId: string | number,
  ): Promise<string | undefined> {
    const rows = (await this.sequelizeInstance.query(
      `${BEST_ORDER_SELECT}
        WHERE so.chain_id = :chainId
          AND ${TOKEN_IS_CONTRACT_SQL}
          AND ${BEST_OFFER_WHERE}
        ORDER BY ${BEST_OFFER_ORDER}
        LIMIT 1`,
      {
        replacements: {
          chainId: +chainId,
          contractAddress: contractAddress.toLowerCase(),
          now: Math.floor(Date.now() / 1000),
        },
        type: QueryTypes.SELECT,
      },
    )) as { id: string }[];
    return rows[0]?.id;
  }

  async _checkExtraExistOrCreate(assetId: string) {
    const extra = await this.assetExtraRepository.findOne({
      where: {
        assetId: assetId,
      },
    });
    if (extra) {
      return extra;
    } else {
      const asset = await this.assetRepository.findOne({
        where: { id: assetId },
        include: [
          {
            model: Contract,
            as: 'Contract',
          },
        ],
      });
      const existCollection = await this.collectionRepository.findOne({
        where: {
          contractAddress: asset.Contract.address,
          chainId: asset.Contract.chainId,
        },
      });
      if (existCollection) {
        await this.createDefaultAssetExtra(assetId, existCollection.id);
      }
    }
  }
}

/**
 * THE definition of "best listing" (the floor) and "best offer", used for an
 * asset and for a collection alike (decision 8):
 *
 *   best listing = the lowest-priced order that is active and not past its
 *                  end time; earlier end time, then older order, on a tie.
 *   best offer   = the one that nets the seller most per unit (offered
 *                  amount minus the order's own fee items,
 *                  core/order-shape/net-price.ts), same conditions and
 *                  tie-break.
 *
 * "Active" already says that the maker holds the token (and enough units of
 * an ERC-1155), has approved Seaport and - for an offer - can pay: an order
 * for which a chain read said otherwise is not in that state
 * (core/order-state).
 */
const BEST_ORDER_SELECT = `
  SELECT so.id, so.per_price, so.platform_type,
         (SELECT c.symbol
            FROM seaport_order_asset ca
            JOIN currency c ON c.id = ca.currency_id
           WHERE ca.seaport_order_id = so.id AND ca.currency_id IS NOT NULL
           LIMIT 1) AS symbol
    FROM seaport_order so
    JOIN seaport_order_asset soa ON soa.seaport_order_id = so.id`;
const BEST_LISTING_WHERE = `soa.side = 0 AND soa.item_type IN (2, 3)
  AND so.category = 'listing' AND ${OFFERABLE_SO_SQL}`;
const BEST_LISTING_ORDER = `so.per_price ASC NULLS LAST, so.platform_type ASC, so.end_time ASC, so.created_at ASC, so.id ASC`;
const BEST_OFFER_WHERE = `soa.side = 1 AND soa.item_type IN (2, 3)
  AND so.category = 'offer' AND ${OFFERABLE_SO_SQL}`;
// ranked by what the seller nets, not the gross per_price (review 2, S4)
const BEST_OFFER_ORDER = `${OFFER_NET_PER_UNIT_SQL} DESC NULLS LAST, so.end_time ASC, so.created_at ASC, so.id ASC`;

export enum UpdateAssetOrderCategory {
  Listing = 'Listing',
  Offer = 'Offer',
  ListingAndOffer = 'ListingAndOffer',
}
