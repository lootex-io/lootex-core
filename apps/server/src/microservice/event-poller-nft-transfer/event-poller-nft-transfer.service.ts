import { backfillChunks, curatedProjects, Project } from '@/common/utils/curated-projects';
import { reportProgressAhead } from '@/common/utils/progress-ahead';
import { CacheService } from '@/common/cache';
import { Inject, Logger, Optional } from '@nestjs/common';
import { OrderStateService } from '@/core/order-state/order-state.service';
import { withSideFailureSink } from '@/common/utils/side-failures';
import { ethers } from 'ethers-v6';
import { InjectModel } from '@nestjs/sequelize';
import { AssetAsEthAccount } from '@/model/entities';
import { RpcHandlerService } from '@/core/third-party-api/rpc/rpc-handler.service';
import { SchedulerRegistry } from '@nestjs/schedule';
import { PollerProgressProject } from '@/model/entities/poller-progress-project.entity';
import { EventPollerDao } from '@/core/dao/event-poller.dao';
import { ERC_1155_ABI, ERC_721_ABI } from './constants';
import { AssetDao } from '@/core/dao/asset-dao';
import { ChainId } from '@/common/utils/types';
import { RpcEnd } from '@/core/third-party-api/rpc/interfaces';
import { ConfigurationService } from '@/configuration';
import { RpcService } from '@/core/third-party-api/rpc/rpc.service';
import { ChainUtil } from '@/common/utils/chain.util';
import { ActiveChainConfig } from '@/common/utils/chain.config';
import {
  inProject,
  NftWhitelistEntry,
  nftWhitelistEnvName,
  parseNftWhitelist,
} from '@/common/utils/nft-whitelist';
import { env } from '@/configuration/env';
import { PollerDeadLetterDao } from '@/core/dao/poller-dead-letter-dao';
import {
  PollerEvent,
  applyRound,
  progressAfterRound,
} from '@/common/utils/poller-retry';
import {
  FinalityOutcome,
  JsonRpcBatch,
  LogFilter,
  RangeLog,
  RangeReadStore,
  RangeTargetStore,
  confirmRanges,
  firstRead,
  getLogsUpTo,
  httpJsonRpcBatch,
} from '@/common/utils/poller-logs';
import { ZERO_ADDRESS } from '@/common/utils/constants';
import { inBackground } from '@/common/utils/background';
import {
  ExclusiveRun,
  JobLockLostError,
  assertRunActive,
  runExclusive,
  POLLER_LOCK_TTL_SECONDS,
} from '@/common/utils/run-exclusive';

export interface EventProject {
  name: string;
  chainId: number;
  abi: any;
  pollingBatch: number;
}

interface AssetSyncTarget {
  contractAddress: string;
  tokenId: string;
  chainId: ChainId;
  // set for ERC1155 (balances of both sides are re-read) and ERC721 burns
  fromAddress?: string;
  toAddress?: string;
  // an ERC721 burn log: no metadata import (the owner is read from chain
  // like for any transfer - review 11 U1: the id may be re-minted)
  isErc721Burn?: boolean;
  blockNumber: number;
}

// how many assets are synced (RPC + metadata fetch) at the same time
const SYNC_CONCURRENCY = 5;
// how long "this asset is synced up to block N" is remembered in Redis
const SYNC_DEDUP_TTL_SECONDS = 600;

export class EventPollerNftTransferService {
  // Only contracts in this set are polled and synced.
  private readonly scopes = new Map<string, NftWhitelistEntry['scope']>();
  private whitelist: Set<string> = new Set();

  // first pause before a range-sync batch the RPC endpoint failed is read again
  rangeSyncRetryDelayMs = 2000;

  // ContractAddress -> Array of {start, end}
  private whitelistRangeConfig: Map<string, { start: number; end: number }[]> =
    new Map();

  private readonly logger = new Logger(EventPollerNftTransferService.name);

  constructor(
    private readonly assetDao: AssetDao,

    private readonly configService: ConfigurationService,

    @InjectModel(AssetAsEthAccount)
    private readonly assetAsEthAccountRepository: typeof AssetAsEthAccount,

    @InjectModel(PollerProgressProject)
    private readonly pollerProgressProjectRepository: typeof PollerProgressProject,

    @Inject(RpcHandlerService)
    readonly rpcHandlerService: RpcHandlerService,

    @Inject(SchedulerRegistry)
    private readonly schedulerRegistry: SchedulerRegistry,

    @Inject(EventPollerDao)
    private readonly eventPollerDao: EventPollerDao,

    private readonly rpcService: RpcService,

    public cacheService: CacheService,

    private readonly pollerDeadLetterDao: PollerDeadLetterDao,

    // review 5 V1: records a listing that could not be re-derived
    @Optional() private readonly orderStateService?: OrderStateService,
  ) {
    const envVarName = nftWhitelistEnvName();
    const entries = parseNftWhitelist(this.configService.get(envVarName));
    for (const entry of entries) {
      this.whitelist.add(entry.address);
      if (entry.scope) this.scopes.set(entry.address, entry.scope);
      if (entry.ranges.length > 0) {
        this.whitelistRangeConfig.set(entry.address, entry.ranges);
      }
    }
    if (entries.length > 0) {
      this.logger.log(
        `Loaded ${entries.length} whitelisted items for ${ActiveChainConfig.name} (ChainID: ${ActiveChainConfig.id}) from ENV ${envVarName}.`,
      );
    } else {
      this.logger.warn(
        `No whitelist configured for ${ActiveChainConfig.name} (${envVarName}). Poller will not sync any NFT.`,
      );
    }
    // optional reorg margin, on top of the one block this poller always leaves
    this.latestBlockOffset += env.pollerConfirmations();
  }

  projects: EventProject[] = [
    {
      name: `NFT_Transfer_${ActiveChainConfig.name}`,
      chainId: ActiveChainConfig.id,
      abi: [ERC_721_ABI, ERC_1155_ABI],
      pollingBatch: 100,
    },
  ];

  // 定義 Transfer 事件的 topics
  ERC721_TRANSFER_TOPIC = ethers.keccak256(
    ethers.toUtf8Bytes('Transfer(address,address,uint256)'),
  );
  ERC1155_TRANSFER_SINGLE_TOPIC = ethers.keccak256(
    ethers.toUtf8Bytes(
      'TransferSingle(address,address,address,uint256,uint256)',
    ),
  );
  ERC1155_TRANSFER_BATCH_TOPIC = ethers.keccak256(
    ethers.toUtf8Bytes(
      'TransferBatch(address,address,address,uint256[],uint256[])',
    ),
  );

  eventFilter = {
    topics: [
      [
        this.ERC721_TRANSFER_TOPIC,
        this.ERC1155_TRANSFER_SINGLE_TOPIC,
        this.ERC1155_TRANSFER_BATCH_TOPIC,
      ],
    ],
  };
  latestBlockOffset = 1; // 真实读取区间(fromBlock, latestBlock - this.latestBlockOffset)

  private readonly erc1155Interface = new ethers.Interface(ERC_1155_ABI);

  // store task running status of every project
  private taskStatusMap = new Map<string, EventTaskStatus>();

  async onModuleInit() {
    // Every project needs a row in poller_progress_project to remember where
    // it stopped. Create it on first boot instead of silently not polling.
    // U10 (review 4): a failure here (RPC down at first boot) no longer
    // disables the project for the life of the process: every round creates
    // the row when it is missing (getLastPolledBlockNumber).
    for (const project of this.projects) {
      try {
        await this.ensureProgressRow(project);
      } catch (err) {
        this.logger.error(
          `Project ${project.name}: can not create its poller_progress_project row yet (retried every round): ${err.message}`,
        );
      }
    }

    inBackground(this.logger, 'syncWhitelistRanges', this.syncWhitelistRanges());
  }

  /**
   * First boot: start from EVENT_POLLER_START_BLOCK, or from the current head.
   * Tokens that already exist are covered by the whitelist range sync.
   */
  async ensureProgressRow(project: EventProject) {
    const existing = await this.pollerProgressProjectRepository.findOne({
      where: { projectName: project.name },
    });
    if (existing) {
      return;
    }

    const configuredStart = Number(
      this.configService.get('EVENT_POLLER_START_BLOCK'),
    );
    const startBlock =
      configuredStart > 0
        ? configuredStart
        : (await this.eventPollerDao.getLatestBlockNumber(project.chainId)) + 1;

    await this.pollerProgressProjectRepository.create({
      projectName: project.name,
      chainId: project.chainId,
      chainName: ActiveChainConfig.name,
      // lastPolledBlock is the last block already handled
      lastPolledBlock: Math.max(startBlock - 1, 0),
    });
    this.logger.log(
      `Created poller_progress_project row for ${project.name}, polling starts at block ${startBlock}`,
    );
  }

  /** The read checkpoint; the row is created when missing (U10). */
  async getLastPolledBlockNumber(project: EventProject): Promise<number> {
    const read = () =>
      this.pollerProgressProjectRepository.findOne({
        where: {
          projectName: project.name,
          chainId: project.chainId,
        },
      });
    let pollerProgress = await read();
    if (!pollerProgress) {
      // throws (the round fails, nothing is saved) while the RPC is down
      await this.ensureProgressRow(project);
      pollerProgress = await read();
      if (!pollerProgress) {
        throw new Error(`${project.name}: no poller_progress_project row`);
      }
    }
    return pollerProgress.lastPolledBlock;
  }

  async saveProgress(project: EventProject, lastPolledBlock: number) {
    const chainProgress = await this.pollerProgressProjectRepository.update(
      {
        lastPolledBlock: lastPolledBlock,
      },
      {
        where: {
          projectName: project.name,
          chainId: project.chainId,
        },
      },
    );
    return chainProgress;
  }

  setEvmPollTasks() {
    if (this.whitelist.size === 0) {
      this.logger.warn('EventPoller setEvmPollTasks: whitelist is empty');
      return;
    }
    for (const project of this.projects) {
      const taskName = `POLLER_TASK_PROJECT_${project.name}`;
      const pollingInterval = 5000; // 5 seconds
      const pollerTaskId = setInterval(() => this.evmPoll(project), pollingInterval);
      this.schedulerRegistry.addInterval(taskName, pollerTaskId);
      this.logger.debug(
        `EventPoller setEvmPollTasks: Registered poller task for project ${project.name}`,
      );
    }
  }

  /**
   * One round, unless the previous one of this project is still running, in
   * this process or in another replica (job lock, T9).
   */
  async evmPoll(project: EventProject) {
    try {
      await runExclusive(
        this.cacheService,
        `nft-poller:${project.name}`,
        POLLER_LOCK_TTL_SECONDS,
        // review 5 V1: a listing re-derivation that fails in this round is
        // recorded (poller_dead_letter) and retried, the transfer goes on
        (run) => this.withSideFailures(() => this._evmPoll(project, run)),
        this.logger,
        { maxRunMs: env.pollerMaxRunMs() },
      );
    } catch (e) {
      this.logger.error(`evmPoll ${project.name} failed: ${e.message}`);
    }
  }

  /**
   * Review 5 V1: the code `fn` runs records a listing it could not re-derive
   * (OrderStateService.recordRevalidationFailure) instead of failing the
   * transfer; without an OrderStateService (unit tests) nothing is recorded
   * and the failure is only logged.
   */
  private withSideFailures<T>(fn: () => Promise<T>): Promise<T> {
    const orderState = this.orderStateService;
    if (!orderState) return fn();
    return withSideFailureSink(
      (orderId, error, context) => orderState.recordRevalidationFailure(orderId, error, context),
      fn,
      // review 9 S1: the side work of an event / a round is bounded; the
      // rest is deferred to the order-revalidate retry (Seaport poller)
      {
        defer: (ids, context) => orderState.deferRevalidations(ids, context),
        budget: {
          maxPerEvent: env.pollerSideMaxPerEvent(),
          eventBudgetMs: env.pollerSideEventBudgetMs(),
          roundBudgetMs: env.pollerSideRoundBudgetMs(),
        },
      },
    );
  }

  /** `run`: the job lock of this round; no checkpoint is written once it was lost */
  async _evmPoll(project: EventProject, run?: ExclusiveRun) {
    this.logger.debug(`evmPoll ${project.name}`);
    const { chainId } = project;

    let fromBlock: number;
    try {
      fromBlock = (await this.getLastPolledBlockNumber(project)) + 1;
    } catch (err) {
      this.logger.warn(
        `chainId ${chainId} ${project.name} getLastPolledBlockNumber Database Error: ${err.message}`,
      );
      return false;
    }

    if (!fromBlock) {
      this.logger.warn(
        `chainId ${chainId} poll: invalid fromBlock. Could result from failing call to DB`,
      );
      return;
    }

    let latestBlock: number;
    try {
      latestBlock = await this.eventPollerDao.getLatestBlockNumber(chainId);
      latestBlock = latestBlock - this.latestBlockOffset;
    } catch (err) {
      this.logger.warn(`chain ${chainId} RPC Error: ${err.message}`);
      this.rpcHandlerService.switchRpcIndex(chainId, RpcEnd.event);
      return;
    }

    if (!latestBlock) {
      this.logger.warn(
        `Project ${project.name} poll: invalid latestBlock[${latestBlock}]. Could result from failure of RPC endpoint`,
      );
      return false;
    }

    // transfers an operator re-queued from the dead letters (behind progress),
    // also while the poller is caught up with the head (G17)
    await this.retryRequeued(project, latestBlock, fromBlock - 1);

    // T12: ranges read once are read again once they are deeper; a range
    // whose second answer differs sends the read checkpoint back
    if (await this.confirmFinality(project, fromBlock - 1, latestBlock, run)) {
      return;
    }

    // review 7 Y6: a saved progress above the head is said loudly (and
    // never moved here); latestBlock is the head less the confirmations
    reportProgressAhead(this.logger, `NFT poller ${project.name}`, chainId, fromBlock - 1, latestBlock + this.latestBlockOffset);
    if (latestBlock < fromBlock) {
      // caught up with the chain head
      return;
    }

    const toBlock =
      fromBlock + project.pollingBatch <= latestBlock
        ? fromBlock + project.pollingBatch
        : latestBlock;

    let events: Array<ethers.Log>;
    let rangeLogs: RangeLog[];
    try {
      // one JSON-RPC batch with the header of toBlock: a node that has not
      // reached toBlock is an error, not "no transfers" (S11)
      rangeLogs = await getLogsUpTo(
        this.logSource(chainId),
        this.logFilters(),
        fromBlock,
        toBlock,
      );
      events = rangeLogs as unknown as ethers.Log[];
    } catch (err) {
      const failures = (this.rangeFailures.get(project.name) ?? 0) + 1;
      this.rangeFailures.set(project.name, failures);
      const message = `chain ${chainId} ${project.name} blocks ${fromBlock}-${toBlock} not read (${failures} time(s) in a row), nothing saved: ${err.message}`;
      if (failures >= env.pollerStallAlertAfter()) {
        this.logger.error(`STALLED NFT poller: ${message}`);
      } else {
        this.logger.warn(message);
      }
      this.rpcHandlerService.switchRpcIndex(chainId, RpcEnd.event);
      return;
    }
    this.rangeFailures.delete(project.name);

    // U19: what earlier reads of these blocks named (a read before a reorg
    // inside the confirmation window, or one that crashed before its
    // record): synced again with this read, also when this read names
    // nothing any more
    const targetStore = this.rangeTargets(project);
    const carried = await targetStore.inRange(fromBlock, toBlock);

    if (events.length === 0 && carried.length === 0) {
      run?.check();
      await this.rangeReads(project).record(firstRead([], fromBlock, toBlock));
      run?.check(); // B10: the lock may be lost during any await
      await this.saveProgress(project, toBlock);
      this.logger.debug(
        `chainId ${chainId} poll: Skip from Block ${fromBlock} to Block ${toBlock}`,
      );
      return;
    }
    this.logger.debug(
      `chainId ${chainId} poll: ${events.length} NFT transfer events from Block ${fromBlock} to Block ${toBlock}`,
    );

    // The same asset often moves several times in one batch (mint + list +
    // sale). The sync reads the current on-chain state, so one sync per
    // asset (per from/to pair for ERC1155) is enough.
    const targets = new Map<string, AssetSyncTarget>();
    // S20: a log that has a transfer topic but can not be decoded is not
    // dropped: it goes through the round like any event that fails (retried,
    // then parked in poller_dead_letter where an operator sees it)
    const undecodable: PollerEvent<AssetSyncTarget>[] = [];
    for (const event of events) {
      let parsed: AssetSyncTarget[];
      try {
        parsed = this.parseEvent(project, event);
      } catch (err) {
        undecodable.push(this.undecodableEvent(event, err));
        continue;
      }
      for (const target of parsed) {
        const key = this.getSyncKey(target);
        const existing = targets.get(key);
        if (!existing || existing.blockNumber < target.blockNumber) {
          targets.set(key, target);
        }
      }
    }

    // U19: stored before anything is applied (write-ahead), kept until the
    // block is final (confirmFinality); then the stored ones this read does
    // not name are added, synced without the Redis de-dup
    run?.check();
    await targetStore.store(
      [...targets.values()].map((target) => ({
        block: target.blockNumber,
        key: this.getSyncKey(target),
        target,
      })),
    );
    const forced = new Set<string>();
    for (const { key, target } of carried) {
      forced.add(key);
      if (!targets.has(key)) targets.set(key, target);
    }

    // Progress never moves past a block with a transfer that could not be
    // applied: the next poll starts at that block again. A transfer that
    // fails EVENT_POLLER_MAX_ATTEMPTS times is parked in poller_dead_letter
    // and no longer holds the poller up (common/utils/poller-retry.ts).
    const round = await applyRound(
      [
        ...[...targets.values()].map((target) => this.toPollerEvent(target)),
        ...undecodable,
      ],
      (pollerEvent) =>
        this.applyRoundEvent(
          pollerEvent.item,
          latestBlock,
          // a range read again after its second read differed: the Redis
          // "synced at" keys of the first answer do not count (T12); nor
          // for a target an earlier read of these blocks named (U19)
          pollerEvent.blockNumber <= (this.rereadUpTo.get(project.name) ?? -1) ||
            forced.has(this.getSyncKey(pollerEvent.item)),
        ),
      this.pollerDeadLetterDao.storeFor('nft-transfer', chainId),
      {
        concurrency: SYNC_CONCURRENCY,
        logger: this.logger,
        label: `NFT transfer poller (chain ${chainId})`,
        stallAfter: env.pollerStallAlertAfter(),
      },
    );
    const done = progressAfterRound(toBlock, round.blocked);
    if (round.blocked.length > 0) {
      this.logger.error(
        `chainId ${chainId} poll: ${round.blocked.length} transfers not applied yet, retrying from block ${done + 1}`,
      );
    }
    if (done >= fromBlock) {
      // what this read answered, for its second read (before the progress)
      run?.check();
      await this.rangeReads(project).record(firstRead(rangeLogs, fromBlock, done));
      run?.check();
      await this.saveProgress(project, done);
      if (done >= (this.rereadUpTo.get(project.name) ?? Infinity)) {
        this.rereadUpTo.delete(project.name);
      }
    }
  }

  private logFilters(): LogFilter[] {
    return [{ address: [...this.whitelist], topics: this.eventFilter.topics }];
  }

  /** poller_range_read of this project (T12) */
  private rangeReads(project: EventProject): RangeReadStore {
    return this.eventPollerDao.rangeReads('nft-transfer', project.name);
  }

  /** poller_range_target of this project (U19) */
  private rangeTargets(project: EventProject): RangeTargetStore<AssetSyncTarget> {
    return this.eventPollerDao.rangeTargets<AssetSyncTarget>('nft-transfer', project.name);
  }

  // project -> last block of a range being read again after its second read
  // differed (see rangeFailuresMap for why these are getters)
  private rereadUpToMap?: Map<string, number>;
  private get rereadUpTo(): Map<string, number> {
    return (this.rereadUpToMap ??= new Map());
  }
  private finalityFailuresMap?: Map<string, number>;

  /**
   * The second read of the ranges that are deep enough (T12,
   * common/utils/poller-logs.ts `confirmRanges`). Returns true when a range
   * differed and the read checkpoint went back; the transfers of the blocks
   * up to the old read checkpoint are then synced again without the Redis
   * de-dup. A second read that fails is retried on the next round.
   */
  private async confirmFinality(
    project: EventProject,
    readCheckpoint: number,
    latestBlock: number,
    // U18: no finalisation / rewind once the round's job lock was lost
    run?: ExclusiveRun,
  ): Promise<boolean> {
    const failures = (this.finalityFailuresMap ??= new Map());
    let outcome: FinalityOutcome;
    try {
      outcome = await confirmRanges({
        batch: this.logSource(project.chainId),
        filters: this.logFilters(),
        store: this.rangeReads(project),
        readCheckpoint,
        latestBlock,
        confirmations: env.pollerConfirmations(),
        rewind: (block) => this.saveProgress(project, block),
        check: () => run?.check(),
      });
      // U19: the targets of final blocks are no longer needed
      for (const range of outcome.finalized) {
        run?.check();
        await this.rangeTargets(project).forgetRange(range.fromBlock, range.toBlock);
      }
    } catch (err) {
      if (err instanceof JobLockLostError) throw err;
      const count = (failures.get(project.name) ?? 0) + 1;
      failures.set(project.name, count);
      const message = `${project.name}: second read of a block range failed (${count} time(s) in a row), the final checkpoint waits: ${err.message}`;
      if (count >= env.pollerStallAlertAfter()) {
        this.logger.error(`STALLED NFT poller finality: ${message}`);
      } else {
        this.logger.warn(message);
      }
      return false;
    }
    failures.delete(project.name);
    if (outcome.changed) {
      const { range, logCount } = outcome.changed;
      this.rereadUpTo.set(
        project.name,
        Math.max(readCheckpoint, this.rereadUpTo.get(project.name) ?? 0),
      );
      this.logger.error(
        `${project.name}: blocks ${range.fromBlock}-${range.toBlock} answered ${logCount} transfer logs on the second read, ${range.logCount} (or other ones) on the first: the range is read and synced again`,
      );
      return true;
    }
    return false;
  }

  // consecutive failed range reads (a plain field would be missing in
  // instances made without the constructor, as the unit tests make them)
  private rangeFailuresMap?: Map<string, number>;
  private get rangeFailures(): Map<string, number> {
    return (this.rangeFailuresMap ??= new Map());
  }

  /** The event RPC pool, one JSON-RPC batch per range (S11). */
  protected logSource(chainId: number): JsonRpcBatch {
    return httpJsonRpcBatch(this.rpcHandlerService.getRpcUrl(chainId, RpcEnd.event));
  }

  /**
   * A transfer log that could not be decoded, as an event that fails every
   * time it is applied (deterministic): retried, then parked with the raw log
   * as its payload. A re-queued one is decoded again (`applyTransfer`).
   */
  private undecodableEvent(event: ethers.Log, err: Error): PollerEvent<AssetSyncTarget> {
    const raw = {
      address: event.address,
      topics: [...event.topics],
      data: event.data,
      blockNumber: event.blockNumber,
      transactionHash: event.transactionHash,
      logIndex: (event as any).logIndex ?? (event as any).index,
    };
    return this.toPollerEvent({
      undecodableLog: raw,
      error: `${err?.message ?? err}`,
    } as unknown as AssetSyncTarget);
  }

  private toPollerEvent(target: AssetSyncTarget): PollerEvent<AssetSyncTarget> {
    const undecodable = (target as unknown as { undecodableLog?: { transactionHash: string; logIndex: number; blockNumber: number } })
      .undecodableLog;
    if (undecodable) {
      // a re-queued undecodable log keeps the key it was parked under
      return {
        key: `undecodable:${undecodable.transactionHash}:${undecodable.logIndex}`,
        blockNumber: undecodable.blockNumber,
        txHash: undecodable.transactionHash,
        logIndex: undecodable.logIndex,
        payload: target,
        item: target,
      };
    }
    return {
      // the block is part of the key: the same pair can trade the token again later
      key: `${target.contractAddress}:${target.tokenId}:${target.fromAddress || ''}:${target.toAddress || ''}@${target.blockNumber}`,
      blockNumber: target.blockNumber,
      payload: target,
      item: target,
    };
  }

  /** Re-applies transfers an operator re-queued (behind the progress). */
  private async retryRequeued(
    project: EventProject,
    headBlock: number,
    upToBlock: number,
  ) {
    const rows = await this.pollerDeadLetterDao.requeued(
      'nft-transfer',
      project.chainId,
      upToBlock,
    );
    if (rows.length === 0) return;
    const round = await applyRound(
      rows.map((row) => this.toPollerEvent(row.payload as AssetSyncTarget)),
      (pollerEvent) => this.applyRoundEvent(pollerEvent.item, headBlock),
      this.pollerDeadLetterDao.storeFor('nft-transfer', project.chainId),
      {
        concurrency: 1,
        logger: this.logger,
        label: `NFT transfer poller (chain ${project.chainId}, re-queued)`,
        stallAfter: env.pollerStallAlertAfter(),
      },
    );
    for (const event of round.applied) {
      this.logger.log(`re-queued transfer ${event.key} applied`);
    }
  }

  /**
   * Sync the assets touched by one transfer log (also used by
   * scripts/backfill_smart.ts).
   */
  async handleEvent(project: EventProject, event: ethers.Log) {
    const headBlock =
      (await this.eventPollerDao.getLatestBlockNumber(project.chainId)) -
      this.latestBlockOffset;
    for (const target of this.parseEvent(project, event)) {
      await this.syncTransferredAsset(target, headBlock);
    }
  }

  /**
   * Turn a Transfer / TransferSingle / TransferBatch log into the assets
   * whose DB rows need to be refreshed.
   */
  parseEvent(project: EventProject, event: ethers.Log): AssetSyncTarget[] {
    try {
      const contractAddress = event.address.toLowerCase();
      if (!this.whitelist.has(contractAddress)) {
        return [];
      }
      const chainId = project.chainId.toString() as ChainId;

      const scope = this.scopes?.get(contractAddress);
      // Scoped projects are ERC-721 only. Ignore other projects before scheduling work.
      if (scope && event.topics[0] !== this.ERC721_TRANSFER_TOPIC) return [];
      // ERC20 Transfer has the same topic0 but only 3 topics
      if (
        event.topics[0] === this.ERC721_TRANSFER_TOPIC &&
        event.topics.length === 4
      ) {
        const from = ('0x' + event.topics[1].slice(26)).toLowerCase();
        const to = ('0x' + event.topics[2].slice(26)).toLowerCase();
        const tokenId = BigInt(event.topics[3]).toString();
        if (!inProject(scope, tokenId)) return [];

        this.logger.log(
          `[event-poller-nft-transfer] erc721TransferEvent contractAddress: ${contractAddress}, from: ${from}, to: ${to}, tokenId: ${tokenId}, chain: ${chainId}, hash: ${event.transactionHash}`,
        );

        return [
          {
            contractAddress,
            tokenId,
            chainId,
            ...(to === ZERO_ADDRESS && {
              fromAddress: from,
              toAddress: to,
              isErc721Burn: true,
            }),
            blockNumber: event.blockNumber,
          },
        ];
      }

      if (event.topics[0] === this.ERC1155_TRANSFER_SINGLE_TOPIC) {
        const { args } = this.erc1155Interface.parseLog({
          topics: [...event.topics],
          data: event.data,
        });

        this.logger.log(
          `[event-poller-nft-transfer] erc1155TransferSingleEvent contractAddress: ${contractAddress}, from: ${args.from}, to: ${args.to}, tokenId: ${args.id.toString()}, value: ${args.value.toString()}, chain: ${chainId}, hash: ${event.transactionHash}`,
        );

        return [
          {
            contractAddress,
            tokenId: args.id.toString(),
            chainId,
            fromAddress: args.from.toLowerCase(),
            toAddress: args.to.toLowerCase(),
            blockNumber: event.blockNumber,
          },
        ];
      }

      if (event.topics[0] === this.ERC1155_TRANSFER_BATCH_TOPIC) {
        const { args } = this.erc1155Interface.parseLog({
          topics: [...event.topics],
          data: event.data,
        });

        this.logger.log(
          `[event-poller-nft-transfer] erc1155TransferBatchEvent contractAddress: ${contractAddress}, from: ${args.from}, to: ${args.to}, tokenIds: ${args.ids.toString()}, chain: ${chainId}, hash: ${event.transactionHash}`,
        );

        return [...args.ids].map((id) => ({
          contractAddress,
          tokenId: id.toString(),
          chainId,
          fromAddress: args.from.toLowerCase(),
          toAddress: args.to.toLowerCase(),
          blockNumber: event.blockNumber,
        }));
      }
    } catch (err) {
      // S20: a log with a transfer topic of a whitelisted contract that does
      // not decode is not "no transfer": the caller records it as a failing
      // event (retried, then parked where an operator sees it)
      this.logger.error(
        `parseEvent Error: ${event.transactionHash} ${err.message}`,
      );
      throw err;
    }
    // provably not a transfer of a token: another contract, or an ERC-20
    // Transfer (same topic0, three topics) of a whitelisted address
    return [];
  }

  getSyncKey(target: AssetSyncTarget) {
    return [
      'poller:nft_transfer_synced',
      target.chainId,
      target.contractAddress,
      target.tokenId,
      target.fromAddress || '',
      target.toAddress || '',
    ].join(':');
  }

  /**
   * Refresh one asset (metadata + ownership) in the DB from chain.
   *
   * De-duplication: after a sync the Redis key holds the block the on-chain
   * state was read at. A later event from an older or equal block (e.g. while
   * catching up, or the same token traded repeatedly) is already reflected
   * and skipped.
   */
  async syncTransferredAsset(
    target: AssetSyncTarget,
    headBlock: number,
  ): Promise<boolean> {
    try {
      await this.applyTransfer(target, headBlock);
      return true;
    } catch (err) {
      this.logger.error(
        `syncTransferredAsset Error: ${target.chainId}/${target.contractAddress}/${target.tokenId} ${err.message}`,
      );
      return false;
    }
  }

  /** As syncTransferredAsset, but throws when the asset could not be synced. */
  /**
   * What a round does with one of its events: an undecodable log (S20) is
   * decoded again — it throws again unless the cause was fixed (a re-queued
   * one) — anything else is a transfer to apply.
   */
  async applyRoundEvent(target: AssetSyncTarget, headBlock: number, force = false) {
    const undecodable = (target as unknown as { undecodableLog?: ethers.Log })
      .undecodableLog;
    if (!undecodable) {
      return this.applyTransfer(target, headBlock, force);
    }
    for (const decoded of this.parseEvent(this.projects[0], undecodable)) {
      await this.applyTransfer(decoded, headBlock, force);
    }
  }

  /** `force`: sync even if the Redis key says the asset is synced (T12 re-read) */
  async applyTransfer(target: AssetSyncTarget, headBlock: number, force = false) {
    const key = this.getSyncKey(target);
    const syncedAtBlock = force ? null : await this.cacheService.getCache<number>(key);
    if (syncedAtBlock && +syncedAtBlock >= target.blockNumber) {
      return;
    }

    const assetKey = {
      contractAddress: target.contractAddress,
      tokenId: target.tokenId,
      chainId: target.chainId,
    };

    if (!target.isErc721Burn) {
      // metadata, and the asset row if the token is new. A metadata host
      // that is down must not hold up the ownership below; a failure of the
      // RPC endpoint is thrown (transient: retried until it recovers).
      await this.assetDao.syncAssetOnChain(assetKey, {
        syncOwnerShip: false,
        rethrowTransient: true,
      });
    }
    // owner / balances from chain, read from a node that has reached the head
    // this round's logs were read up to, and the listings that depend on them.
    // Throws when the chain can not be read.
    const synced = await this.assetDao.syncOwnershipFromChain(
      {
        ...assetKey,
        fromAddress: target.fromAddress,
        toAddress: target.toAddress,
      },
      {
        atLeastBlock: headBlock,
        rethrowTransient: true,
      },
    );
    if (!synced && !target.isErc721Burn) {
      // G14: a token of a whitelisted contract that could not be imported
      // (its metadata could not be read) is not "done": it is retried and,
      // after EVENT_POLLER_MAX_ATTEMPTS, parked where an operator sees it.
      // (A burn of a token that was never imported has nothing to sync.)
      throw new Error(
        `asset ${target.chainId}/${target.contractAddress}/${target.tokenId} could not be imported`,
      );
    }

    // only now: the key says "the state at headBlock is in the database"
    await this.cacheService.setCache(key, headBlock, SYNC_DEDUP_TTL_SECONDS);
  }

  /**
   * Range sync checkpoints live in poller_progress_project (one row per
   * range, lastPolledBlock = last synced token id) so that a restart or a
   * Redis flush does not trigger a full resync.
   */
  getRangeProgressName(address: string, range: { start: number; end: number }) {
    return `NFT_RangeSync_${ActiveChainConfig.id}_${address}_${range.start}_${range.end}`;
  }

  async saveRangeProgress(progressName: string, lastSyncedTokenId: number) {
    await this.pollerProgressProjectRepository.upsert({
      projectName: progressName,
      chainId: ActiveChainConfig.id,
      chainName: ActiveChainConfig.name,
      lastPolledBlock: lastSyncedTokenId,
    });
  }

  /** Two outstanding chunks at most. A missed import is retried on the next
   * pass, independently of every other chunk and of live transfer polling. */
  private stopping = false;

  onModuleDestroy() {
    this.stopping = true;
  }

  private async backfill(projects: Project[]) {
    const visit = async ({ address, start, end }: { address: string; start: number; end: number }) => {
      const key = this.getRangeProgressName(address, { start, end });
      try {
        const row = await this.pollerProgressProjectRepository.findOne({ where: { projectName: key } });
        const next = row ? Number(row.lastPolledBlock) + 1 : start;
        if (next > end) return false;
        await runExclusive(this.cacheService, `nft-range-sync:${key}`, 180, async (run) => {
          const scanned = await this.withSideFailures(() =>
            this.runBatchSync(address, next, end, key, run),
          );
          run.check();
          if (scanned) {
            await this.saveRangeProgress(key.replace('NFT_RangeSync_', 'NFT_Scanned_'), 0);
          }
        }, this.logger);
      } catch (error) {
        this.logger.warn(`Backfill ${key} pending retry: ${error.name}`);
      }
      return true;
    };
    // Make each collection visible before starting the longer sweep.
    for (const { address, sample } of projects) {
      if (this.stopping) return;
      await visit({ address, start: sample, end: sample });
    }
    while (!this.stopping) {
      const chunks = backfillChunks(projects);
      const worker = async () => {
        for (const chunk of chunks) {
          if (this.stopping) return;
          if (!await visit(chunk)) continue;
          // Keep historical scanning below live polling priority.
          await new Promise(resolve => setTimeout(resolve, 1500));
        }
      };
      await Promise.all([worker(), worker()]);
      if (!this.stopping) await new Promise(resolve => setTimeout(resolve, 15 * 60_000).unref());
    }
  }

  async syncWhitelistRanges() {
    this.logger.log('Starting syncWhitelistRanges...');
    const projects = curatedProjects();
    if (projects.length) return this.backfill(projects);

    for (const [address, ranges] of this.whitelistRangeConfig) {
      for (const range of ranges) {
        const progressName = this.getRangeProgressName(address, range);
        let startFrom = range.start;

        try {
          const progress = await this.pollerProgressProjectRepository.findOne({
            where: { projectName: progressName },
          });

          if (progress) {
            const lastSyncedTokenId = progress.lastPolledBlock;

            if (lastSyncedTokenId >= range.end) {
              this.logger.log(
                `Skipping whitelist range for ${address}: ${range.start} to ${range.end} (Fully Synced at ${lastSyncedTokenId})`,
              );
              continue;
            }

            if (lastSyncedTokenId >= range.start) {
              startFrom = lastSyncedTokenId + 1;
              this.logger.log(
                `Resuming whitelist range for ${address}: from ${startFrom} (Last synced: ${lastSyncedTokenId}) to ${range.end}`,
              );
            }
          } else {
            this.logger.log(
              `Syncing whitelist range for ${address}: ${range.start} to ${range.end}`,
            );
          }
        } catch (err) {
          this.logger.error(
            `Can not read range sync progress ${progressName}: ${err.message}`,
          );
        }

        // one replica per range (job lock, T9); another one skips it
        // review 6 X23: the run of the lock goes to the sync, which stops
        // reading and writing once the lock is lost (or the watchdog
        // abandoned the run)
        runExclusive(
          this.cacheService,
          `nft-range-sync:${progressName}`,
          600,
          (run) =>
            this.withSideFailures(() =>
              this.runBatchSync(address, startFrom, range.end, progressName, run),
            ),
          this.logger,
        ).catch((err) =>
          this.logger.error(
            `Error syncing range ${address} ${range.start}-${range.end}: ${err.message}`,
          ),
        );
      }
    }
  }

  /**
   * `run` (review 6 X23): the job lock's run (syncWhitelistRanges). Checked
   * before every batch, every read attempt and every write (owner row,
   * checkpoint): a sync whose lock was lost writes nothing more and stops
   * (JobLockLostError is not swallowed). The writes also call
   * assertRunActive (the run of the AsyncLocalStorage, review 5 V9).
   */
  async runBatchSync(
    contractAddress: string,
    start: number,
    end: number,
    progressName: string,
    run?: ExclusiveRun,
  ) {
    const check = (what: string) => {
      run?.check();
      assertRunActive(`range sync ${progressName}: ${what}`);
    };
    const chainId = ActiveChainConfig.id;
    const BATCH_SIZE = 50;
    const concurrency = env.curatedProjects() ? 3 : RANGE_SYNC_CONCURRENCY;
    const rpcChain = ChainUtil.chainIdToRpcChain(chainId);

    // The checkpoint stops in front of the first token that could not be
    // imported; later tokens are still synced, and a restart resumes at the
    // failed one (ownership question 14).
    let firstFailedTokenId: number = null;
    try {
      for (let i = start; i <= end; i += BATCH_SIZE) {
        check('next batch');
        const batchEnd = Math.min(i + BATCH_SIZE - 1, end);
        const tokenIds = [];
        for (let j = i; j <= batchEnd; j++) {
          tokenIds.push(j.toString());
        }

        this.logger.debug(
          `Syncing batch ${tokenIds[0]} - ${tokenIds[tokenIds.length - 1]} for ${contractAddress}`,
        );

        // Construct Multicall Request
        const callData = [];
        tokenIds.forEach((id) => {
          callData.push({
            method: 'ownerOf',
            param: [id],
          });
          callData.push({
            method: 'tokenURI',
            param: [id],
          });
        });

        // A failure of the RPC endpoint is not the end of the range: the
        // batch is read again (with a growing pause) until it answers.
        let results: Awaited<ReturnType<RpcService['get']>>;
        for (let attempt = 1; ; attempt++) {
          check('read');
          try {
            results = await this.rpcService.get(rpcChain, [
              {
                contractAddress: contractAddress,
                callData: callData,
                context: {},
              },
            ]);
            break;
          } catch (err) {
            if (err instanceof JobLockLostError) throw err;
            this.logger.warn(
              `Range sync ${progressName}: tokens ${i}-${batchEnd} could not be read (attempt ${attempt}), read again: ${err.message}`,
            );
            await new Promise((r) =>
              setTimeout(
                r,
                Math.min(60_000, this.rangeSyncRetryDelayMs * 2 ** (attempt - 1)),
              ),
            );
          }
        }

        if (results && results.length > 0) {
          const returnValues = results[0].value;
          const readBlock = (results as { blockNumber?: number | null }).blockNumber ?? null;

          const failed: number[] = [];
          const syncToken = async (k: number) => {
            const ownerRes = returnValues[k * 2];
            const uriRes = returnValues[k * 2 + 1];
            // Decision 14: curated identities do not depend on an optional URI.
            const curated = !!env.curatedProjects();
            if (!ownerRes.success || (!curated && !uriRes.success)) return;

            const ownerAddress = ownerRes.returnValues[0].toLowerCase();
            const uri = uriRes.success ? uriRes.returnValues[0] ?? '' : '';
            const rangeRead = curated ? { owner: ownerAddress, uri } : undefined;
            // Ensure the asset exists, ownership is written below
            check('asset import');
            const asset = await this.assetDao.syncAssetOnChain(
              {
                chainId: chainId.toString() as ChainId,
                contractAddress: contractAddress,
                tokenId: tokenIds[k],
              },
              // U5 / W3 #8 (coordinator decision): the range sync is the
              // trusted caller - token ids from the configured whitelist
              // ranges whose ownerOf / tokenURI answered - so its metadata
              // failures count like the transfer poller's
              { rpcEnd: RpcEnd.default, syncOwnerShip: false, countFailures: true, rangeRead },
            );
            if (!asset) {
              failed.push(k);
              return;
            }

            const assetEthAccount =
              await this.assetAsEthAccountRepository.findOne({
                where: { assetId: asset.id, contractId: asset.contractId },
              });
            if (assetEthAccount && assetEthAccount.ownerAddress?.toLowerCase() !== ownerAddress) {
              // A lagging RPC node cannot resolve a newer range observation.
              check('owner reconciliation');
              const reconciled = await this.assetDao.syncOwnershipFromChain(
                {
                  contractAddress,
                  tokenId: tokenIds[k],
                  chainId: chainId.toString() as ChainId,
                  fromAddress: undefined,
                  toAddress: undefined,
                },
                readBlock === null ? undefined : { atLeastBlock: readBlock },
              );
              if (!reconciled) failed.push(k);
            } else if (!assetEthAccount || readBlock !== null) {
              // A matching owner can still have an older or unknown block.
              check('owner row');
              // review 9 S3: one statement, never a second owner row (the
              // transfer poller may have written one since the findOne), and
              // only if this multicall was read at a block at least as new
              // as the stored owner's
              await this.assetDao.replaceErc721Owner(
                asset.id,
                ownerAddress,
                asset.contractId,
                readBlock,
              );
            }
          };

          // The first token goes alone: it creates the contract and
          // collection rows the others attach to.
          await syncToken(0);
          for (
            let k = 1;
            k < tokenIds.length;
            k += concurrency
          ) {
            const chunk = [];
            for (
              let n = k;
              n < Math.min(k + concurrency, tokenIds.length);
              n++
            ) {
              chunk.push(syncToken(n));
            }
            await Promise.all(chunk);
          }

          // a second and third try for what failed (metadata host, RPC)
          for (let attempt = 0; attempt < 2 && failed.length > 0; attempt++) {
            await new Promise((r) => setTimeout(r, 2000));
            for (const k of failed.splice(0)) {
              await syncToken(k);
            }
          }
          if (failed.length > 0 && firstFailedTokenId === null) {
            firstFailedTokenId = +tokenIds[Math.min(...failed)];
            this.logger.error(
              `Range sync ${progressName}: token ${firstFailedTokenId} could not be imported; the checkpoint stays in front of it`,
            );
          }
        } else if (firstFailedTokenId === null) {
          // the batch could not be read at all
          firstFailedTokenId = i;
          this.logger.error(
            `Range sync ${progressName}: tokens ${i}-${batchEnd} could not be read; the checkpoint stays in front of them`,
          );
        }

        // Checkpoint: the last token up to which everything is imported
        const checkpoint =
          firstFailedTokenId === null ? batchEnd : firstFailedTokenId - 1;
        if (checkpoint >= start) {
          check('checkpoint');
          await this.saveRangeProgress(progressName, checkpoint);
        }

        // Sleep slightly to avoid rate limit
        await new Promise((r) => setTimeout(r, 200));
      }

      if (firstFailedTokenId === null) {
        this.logger.log(`Range Sync Completed: ${progressName} (End: ${end})`);
      }
      return true;
    } catch (err) {
      // a lost lock ends the run (runExclusive reports it), never swallowed
      if (err instanceof JobLockLostError || run?.signal.aborted) throw err;
      this.logger.error(`runBatchSync failed fatal: ${contractAddress}`, err);
    }
  }

  getTaskStatus(name: string): EventTaskStatus {
    return this.taskStatusMap.get(name) || EventTaskStatus.Init;
  }

  setTaskStatus(name: string, status: EventTaskStatus) {
    return this.taskStatusMap.set(name, status);
  }
}

// Tokens of a whitelist range imported in parallel (one RPC call + one metadata fetch each)
const RANGE_SYNC_CONCURRENCY = 8;

enum EventTaskStatus {
  Init,
  Running,
  Finished,
}
