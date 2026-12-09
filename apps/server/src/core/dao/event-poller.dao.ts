import { Injectable } from '@nestjs/common';
import { RpcHandlerService } from '@/core/third-party-api/rpc/rpc-handler.service';
import { Cacheable } from '@/common/decorator/cacheable.decorator';
import { ethers } from 'ethers';
import { RpcEnd } from '@/core/third-party-api/rpc/interfaces';
import { QueryTypes } from 'sequelize';
import { Sequelize } from 'sequelize-typescript';
import {
  RangeRead,
  RangeReadStore,
  RangeTargetStore,
} from '@/common/utils/poller-logs';

@Injectable()
export class EventPollerDao {
  constructor(
    protected readonly rpcHandlerService: RpcHandlerService,
    private readonly sequelize: Sequelize,
  ) {}

  /**
   * First reads of block ranges whose second read is still due (range
   * finality, T12; table poller_range_read,
   * db/migrations/202612080030_poller_range_read.sql). `scope` is the chain
   * id for the Seaport poller and the project name for the NFT poller.
   */
  rangeReads(poller: 'seaport' | 'nft-transfer', scope: string | number): RangeReadStore {
    const key = { poller, scope: `${scope}` };
    return {
      record: async (read: RangeRead) => {
        await this.sequelize.transaction(async (transaction) => {
          // a record this read overlaps is out of date (other range bounds)
          await this.sequelize.query(
            `DELETE FROM poller_range_read
              WHERE poller = :poller AND scope = :scope
                AND from_block > :fromBlock AND from_block <= :toBlock`,
            { replacements: { ...key, ...read }, transaction },
          );
          await this.sequelize.query(
            `INSERT INTO poller_range_read (poller, scope, from_block, to_block, digest, log_count)
             VALUES (:poller, :scope, :fromBlock, :toBlock, :digest, :logCount)
             ON CONFLICT (poller, scope, from_block) DO UPDATE
               SET to_block = EXCLUDED.to_block, digest = EXCLUDED.digest,
                   log_count = EXCLUDED.log_count, read_at = now()`,
            { replacements: { ...key, ...read }, transaction },
          );
        });
      },
      pending: async (upTo: number, limit: number) =>
        (await this.sequelize.query(
          `SELECT from_block::int AS "fromBlock", to_block::int AS "toBlock",
                  digest, log_count AS "logCount"
             FROM poller_range_read
            WHERE poller = :poller AND scope = :scope AND from_block <= :upTo
            ORDER BY from_block
            LIMIT :limit`,
          { replacements: { ...key, upTo, limit }, type: QueryTypes.SELECT },
        )) as RangeRead[],
      finalize: async (fromBlock: number) => {
        await this.sequelize.query(
          `DELETE FROM poller_range_read
            WHERE poller = :poller AND scope = :scope AND from_block = :fromBlock`,
          { replacements: { ...key, fromBlock } },
        );
      },
      forgetFrom: async (fromBlock: number) => {
        await this.sequelize.query(
          `DELETE FROM poller_range_read
            WHERE poller = :poller AND scope = :scope AND from_block >= :fromBlock`,
          { replacements: { ...key, fromBlock } },
        );
      },
    };
  }

  /**
   * U19 (review 4): what the reads of blocks that are not final yet named
   * (table poller_range_target, db/migrations/202612080050_poller_range_target.sql).
   * Written BEFORE a read is applied, kept until the block is final; every
   * read of a block syncs all targets stored for it, so a re-read after a
   * reorg inside the confirmation window also syncs what only the vanished
   * logs named. Model: specs/PollerProgress.tla `tg`, S10.
   */
  rangeTargets<T>(poller: 'nft-transfer', scope: string | number): RangeTargetStore<T> {
    const key = { poller, scope: `${scope}` };
    return {
      store: async (targets) => {
        for (let i = 0; i < targets.length; i += 500) {
          const chunk = targets.slice(i, i + 500);
          if (chunk.length === 0) continue;
          await this.sequelize.query(
            `INSERT INTO poller_range_target (poller, scope, block, target_key, target)
             SELECT :poller, :scope, t.block, t.target_key, t.target
               FROM jsonb_to_recordset(CAST(:rows AS jsonb))
                    AS t(block bigint, target_key text, target jsonb)
             ON CONFLICT (poller, scope, block, target_key) DO NOTHING`,
            {
              replacements: {
                ...key,
                rows: JSON.stringify(
                  chunk.map((t) => ({ block: t.block, target_key: t.key, target: t.target })),
                ),
              },
            },
          );
        }
      },
      inRange: async (fromBlock, toBlock) =>
        (
          (await this.sequelize.query(
            `SELECT block::int AS block, target_key AS key, target
               FROM poller_range_target
              WHERE poller = :poller AND scope = :scope
                AND block BETWEEN :fromBlock AND :toBlock
              ORDER BY block, target_key`,
            { replacements: { ...key, fromBlock, toBlock }, type: QueryTypes.SELECT },
          )) as { block: number; key: string; target: T }[]
        ),
      forgetRange: async (fromBlock, toBlock) => {
        await this.sequelize.query(
          `DELETE FROM poller_range_target
            WHERE poller = :poller AND scope = :scope
              AND block BETWEEN :fromBlock AND :toBlock`,
          { replacements: { ...key, fromBlock, toBlock } },
        );
      },
    };
  }

  @Cacheable({ seconds: 5 })
  async getLatestBlockNumber(chainId: number): Promise<number> {
    this.rpcHandlerService.incrCounter(
      'EventPollerDao',
      'getLatestBlockNumber',
      chainId,
    );
    const block = await this.rpcHandlerService
      .createStaticJsonRpcProvider(chainId, RpcEnd.event)
      .getBlock('latest');
    const blockNumber = block.number;
    return blockNumber;
  }

  async queryFilter(data: {
    chainId: number;
    contract: ethers.Contract;
    eventFilter;
    fromBlock: number;
    toBlock: number;
  }) {
    this.rpcHandlerService.incrCounter(
      'EventPollerDao',
      'queryFilter',
      data.chainId,
    );
    return await data.contract.queryFilter(
      data.eventFilter,
      data.fromBlock,
      data.toBlock,
    );
  }
}
