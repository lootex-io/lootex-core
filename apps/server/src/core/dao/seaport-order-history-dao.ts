import { Injectable } from '@nestjs/common';
import { OrderStatus } from '@/model/entities/constant-model';
import { Op } from 'sequelize';
import { InjectModel } from '@nestjs/sequelize';
import { SeaportOrderHistory } from '@/model/entities';
import { AssetEventCategory } from '@/api/v3/asset/asset.interface';
import { assertRunActive } from '@/common/utils/run-exclusive';
import { byteaTextSql } from './castable';

/** X8 (review 6): the hash column as text, never raises */
const HASH_TEXT_SQL = byteaTextSql('hash');

@Injectable()
export class SeaportOrderHistoryDao {
  constructor(
    @InjectModel(SeaportOrderHistory)
    private readonly seaportOrderHistoryRepository: typeof SeaportOrderHistory,
  ) {
    //
    // setTimeout(async () => {
    //   await this.updateOrderHistoryStatus(
    //     {
    //       orderHash:
    //         '0x7318318ec08486e55c9b125c22e35b2829754c06b6716411e8f7803b56eff0af',
    //       chainId: 137,
    //     },
    //     OrderStatus.VALIDATED,
    //   );
    // }, 5000);
  }

  /**
   * U9 (review 4): the transaction `txHash` was read with these Seaport
   * fill / cancel logs (log index + order hash), all of them applied. A
   * sale / cancel row of the same transaction and the same order that
   * carries ANOTHER log index comes from an earlier answer of the chain that
   * a reorg inside the confirmation window replaced (the transaction was
   * re-mined at another position): it is deleted, so one row per log the
   * chain has remains. Only orders the read names are touched (the
   * replacement row exists first: a sale is never lost); rows without a log
   * index (legacy) are left alone. Decision 11: nothing else is retracted.
   * Returns the ids of the deleted rows.
   */
  async deleteSupersededEventRows(
    chainId: number,
    txHash: string,
    logs: { logIndex: number; orderHash: string }[],
  ): Promise<string[]> {
    if (logs.length === 0) return [];
    // V9 (review 5): a poller run told to stop deletes nothing
    assertRunActive('deleteSupersededEventRows');
    const sequelize = this.seaportOrderHistoryRepository.sequelize;
    const keep = logs.map((log) => `${log.logIndex}:${log.orderHash.toLowerCase()}`);
    const hashes = [...new Set(logs.map((log) => log.orderHash.toLowerCase()))];
    const [rows] = await sequelize.query(
      `DELETE FROM seaport_order_history
        WHERE chain_id = :chainId
          AND tx_hash IN (convert_to(:txHash, 'utf8'), convert_to(lower(:txHash), 'utf8'))
          AND category IN ('sale', 'cancel')
          AND log_index IS NOT NULL
          AND lower(${HASH_TEXT_SQL}) IN (:hashes)
          AND (log_index::text || ':' || lower(${HASH_TEXT_SQL})) NOT IN (:keep)
        RETURNING id`,
      { replacements: { chainId, txHash, hashes, keep } },
    );
    return (rows as { id: string }[]).map((row) => row.id);
  }

  /**
   * update order status for order history， default for listing|offer category
   */
  async updateOrderHistoryStatus(
    where: { orderHash: string; chainId: number; category?: [string] },
    orderStatus: OrderStatus,
  ) {
    const orderStatusConditions = {
      [OrderStatus.FULFILLED]: {},
      // a filled order that its maker cancels afterwards stays Fulfilled
      [OrderStatus.CANCELED]: {
        orderStatus: { [Op.not]: [OrderStatus.FULFILLED] },
      },
      [OrderStatus.VALIDATED]: {
        orderStatus: {
          [Op.not]: [OrderStatus.FULFILLED, OrderStatus.CANCELED],
        },
      },
      [OrderStatus.EXPIRED]: {
        orderStatus: {
          [Op.not]: [OrderStatus.FULFILLED, OrderStatus.CANCELED],
        },
      },
    };

    const condition = orderStatusConditions[orderStatus];

    const whereCondition = {
      hash: where.orderHash,
      chainId: where.chainId,
      category: {
        [Op.or]: where.category ?? [
          AssetEventCategory.LIST,
          AssetEventCategory.OFFER,
          AssetEventCategory.COLLECTION_OFFER,
        ],
      },
      ...condition, // Merge condition based on orderStatus
    };

    await this.seaportOrderHistoryRepository.update(
      { orderStatus: orderStatus },
      { where: whereCondition },
    );
  }
}
