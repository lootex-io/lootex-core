import { reportProgressAhead } from '@/common/utils/progress-ahead';
import { OrderCancelledResponse } from './../../api/v3/order/order.interface';
import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ethers } from 'ethers';
import {
  COUNTER_INCREMENTED_SIGNATURE,
  ORDER_CANCELLED_SIGNATURE,
  ORDER_FULFILLED_SIGNATURE,
  ORDER_VALIDATED_SIGNATURE,
  PollingBatch,
  PollingInterval,
  SEAPORT_ABI,
  SeaportAddresses,
  SupportedChains,
} from './constants';
import { SchedulerRegistry } from '@nestjs/schedule';
import { PollerProgress, SeaportOrder } from '@/model/entities';
import { ConfigurationService } from '@/configuration';
import { OrderFulfilledResponse } from '@/api/v3/order/order.interface';
import { InjectModel } from '@nestjs/sequelize';
import { ChainMap } from '@/common/libs/libs.service';
import { OrderStatus } from '@/model/entities/constant-model';
import { SeaportOrderHistoryDao } from '@/core/dao/seaport-order-history-dao';
import { OrderService } from '@/api/v3/order/order.service';
import { CacheService } from '@/common/cache';
import { RpcHandlerService } from '@/core/third-party-api/rpc/rpc-handler.service';
import { EventPollerDao } from '@/core/dao/event-poller.dao';
import { RpcEnd } from '@/core/third-party-api/rpc/interfaces';
import { OrderStateService } from '@/core/order-state/order-state.service';
import { withSideFailureSink } from '@/common/utils/side-failures';
import { env } from '@/configuration/env';
import { PollerDeadLetterDao } from '@/core/dao/poller-dead-letter-dao';
import { createEthersProvider } from '@/core/clients/rpc-clients';
import {
  PollerEvent,
  applyRound,
  progressAfterRound,
  redactUrls,
  rpcRequest,
  TransientRpcError,
} from '@/common/utils/poller-retry';
import {
  ExclusiveRun,
  JobLockLostError,
  runExclusive,
  POLLER_LOCK_TTL_SECONDS,
} from '@/common/utils/run-exclusive';
import {
  FinalityOutcome,
  JsonRpcBatch,
  LogIdentity,
  RangeReadStore,
  confirmRanges,
  firstRead,
  getLogsUpTo,
  httpJsonRpcBatch,
} from '@/common/utils/poller-logs';

@Injectable()
export class EventPollerService implements OnModuleInit {
  private readonly logger = new Logger(EventPollerService.name);
  private readonly eventFilter: ethers.EventFilter;
  private readonly seaportInterface = new ethers.utils.Interface(SEAPORT_ABI);

  constructor(
    @InjectModel(SeaportOrder)
    private readonly seaportOrderRepository: typeof SeaportOrder,

    @InjectModel(PollerProgress)
    private readonly pollerProgressRepository: typeof PollerProgress,

    private readonly schedulerRegistry: SchedulerRegistry,

    private readonly configService: ConfigurationService,

    private seaportOrderHistoryDao: SeaportOrderHistoryDao,

    private rpcHandlerService: RpcHandlerService,

    private orderService: OrderService,
    private eventPollerDao: EventPollerDao,

    private cacheService: CacheService,

    private orderStateService: OrderStateService,

    private pollerDeadLetterDao: PollerDeadLetterDao,
  ) {
    this.eventFilter = {
      topics: [
        // [[A, B, C, D]]: A or B or C or D
        [
          ethers.utils.id(ORDER_FULFILLED_SIGNATURE),
          ethers.utils.id(ORDER_CANCELLED_SIGNATURE),
          ethers.utils.id(ORDER_VALIDATED_SIGNATURE),
          ethers.utils.id(COUNTER_INCREMENTED_SIGNATURE),
        ],
      ],
    };
  }

  async onModuleInit() {
    for (const chainName of SupportedChains) {
      const chainId = +ChainMap[chainName].id;
      try {
        await this.ensureProgressRow(chainId, chainName);
      } catch (err) {
        this.logger.error(
          `chainId ${chainId} can not create its poller_progress row: ${err.message}`,
        );
      }
    }
  }

  /**
   * The poller needs a poller_progress row to remember where it stopped.
   * On first boot start from EVENT_POLLER_START_BLOCK, or from the current
   * head (orders can only be filled after this marketplace went live).
   */
  async ensureProgressRow(chainId: number, chainName: string) {
    const existing = await this.pollerProgressRepository.findOne({
      where: { chainId },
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
        : (await this.eventPollerDao.getLatestBlockNumber(chainId)) + 1;

    await this.pollerProgressRepository.create({
      chainId,
      chainName,
      // lastPolledBlock is the last block already handled
      lastPolledBlock: startBlock - 1,
    });
    this.logger.log(
      `Created poller_progress row for chainId ${chainId}, polling starts at block ${startBlock}`,
    );
  }

  /**
   * One poll task per chain. Every configured Seaport address
   * (`CHAIN_SEAPORT_ADDRESS`, comma separated) is read in the same round,
   * for the same block range, and the chain's one `poller_progress` row moves
   * once per round (G17: one task per address shared that row, so one
   * address overwrote another's progress, and an RPC error of one left the
   * others waiting for it for good).
   */
  setEvmPollTasks() {
    for (const chainName of SupportedChains) {
      const chainId = +ChainMap[chainName].id;
      const rpcName = ChainMap[chainName].RPC;
      const seaportAddresses = (SeaportAddresses[chainName] ?? []).map(
        (address) => address.toLowerCase(),
      );
      if (!seaportAddresses.length) {
        this.logger.warn(
          `EventPoller setEvmPollTasks: no Seaport address configured for ${chainName} (CHAIN_SEAPORT_ADDRESS), nothing to poll`,
        );
        continue;
      }
      const pollerTaskId = setInterval(
        () => this.evmPoll(chainId, seaportAddresses, PollingBatch[chainName]),
        PollingInterval[chainName],
      );
      this.schedulerRegistry.addInterval(`POLLER_TASK_${rpcName}`, pollerTaskId);
      this.logger.debug(
        `EventPoller setEvmPollTasks: Registered poller task for chain ${rpcName}, Seaport ${seaportAddresses.join(', ')}`,
      );
    }
  }

  /**
   * The read checkpoint. U10 (review 4): the row is created here when it is
   * missing (first boot with the RPC endpoint down: `onModuleInit` could not
   * create it and only logged), so the poller starts as soon as the endpoint
   * answers instead of throwing on a missing row every round for good.
   */
  async getLastPolledBlockNumber(chainId: number): Promise<number> {
    const read = () =>
      this.pollerProgressRepository.findOne({ where: { chainId } });
    let pollerProgress = await read();
    if (!pollerProgress) {
      const chainName = SupportedChains.find(
        (name) => +ChainMap[name]?.id === +chainId,
      );
      if (!chainName) {
        throw new Error(`chainId ${chainId} is not a supported chain`);
      }
      // throws (the round fails, nothing is saved) while the RPC is down
      await this.ensureProgressRow(chainId, chainName);
      pollerProgress = await read();
      if (!pollerProgress) {
        throw new Error(`chainId ${chainId}: no poller_progress row`);
      }
    }
    return pollerProgress.lastPolledBlock;
  }

  async saveProgress(chainId: number, lastPolledBlock: number) {
    const chainProgress = await this.pollerProgressRepository.update(
      {
        lastPolledBlock: lastPolledBlock,
      },
      {
        where: {
          chainId: chainId,
        },
      },
    );
    return chainProgress;
  }

  /** The event RPC pool: block timestamps come from it. */
  protected eventProvider(chainId: number): ethers.providers.Provider {
    const rpcUrl = this.rpcHandlerService.getRpcUrl(chainId, RpcEnd.event);
    return createEthersProvider(rpcUrl, +chainId);
  }

  /**
   * The event RPC pool, as one JSON-RPC batch per range: the logs and the
   * header of the range's last block come from the same node (S11,
   * common/utils/poller-logs.ts).
   */
  protected logSource(chainId: number): JsonRpcBatch {
    return httpJsonRpcBatch(
      this.rpcHandlerService.getRpcUrl(chainId, RpcEnd.event),
    );
  }

  /**
   * One round, unless the previous one of this chain is still running, in
   * this process or in another replica (job lock, T9). Rounds are safe to
   * overlap anyway (idempotent handlers; each round saves progress only past
   * what it applied itself), the lock only saves the duplicate work.
   */
  async evmPoll(
    chainId: number,
    seaportAddresses: string[],
    pollingBatch: number,
  ): Promise<boolean> {
    let done = false;
    try {
      await runExclusive(
        this.cacheService,
        `seaport-poller:${chainId}`,
        POLLER_LOCK_TTL_SECONDS,
        async (run) => {
          // review 5 V1: a listing re-derivation that fails in this round
          // (after a fill) is recorded in poller_dead_letter and retried by
          // the next rounds; the event goes on
          done = await withSideFailureSink(
            (orderId, error, context) =>
              this.orderStateService.recordRevalidationFailure(orderId, error, context),
            () => this.pollRound(chainId, seaportAddresses, pollingBatch, run),
            // review 9 S1: the side work of an event / a round is bounded;
            // the rest is deferred to the retry below (retrySideFailures)
            {
              defer: (ids, context) => this.orderStateService.deferRevalidations(ids, context),
              budget: {
                maxPerEvent: env.pollerSideMaxPerEvent(),
                eventBudgetMs: env.pollerSideEventBudgetMs(),
                roundBudgetMs: env.pollerSideRoundBudgetMs(),
              },
            },
          );
          // review 6 X16: the retries of failed side re-derivations run
          // AFTER the event range (never in front of it), under a row / time
          // budget and a per-contract circuit breaker: an order whose
          // contract hangs can not use up the round
          await this.retrySideFailures(chainId);
        },
        this.logger,
        { maxRunMs: env.pollerMaxRunMs() },
      );
    } catch (err) {
      this.logger.error(`chainId ${chainId} poll failed: ${err.message}`);
      return false;
    }
    return done;
  }

  /**
   * Review 5 V1 / review 6 X16: orders whose side re-derivation failed in an
   * earlier event (recorded instead of holding the poller) are retried here,
   * after the round's event range, each on its own, at the block stored
   * with it (X2), within OrderStateService's per-round budget; never throws
   * for an order (it is recorded again / parked), only when the lock is lost.
   */
  async retrySideFailures(chainId: number) {
    try {
      await this.orderStateService.retryFailedRevalidations(chainId);
    } catch (err) {
      if (err instanceof JobLockLostError) throw err;
      this.logger.error(`chainId ${chainId}: retry of failed order re-derivations: ${redactUrls(`${err?.message ?? err}`)}`);
    }
  }

  async pollRound(
    chainId: number,
    seaportAddresses: string[],
    pollingBatch: number,
    // the job lock of this round: no checkpoint is written once it was lost
    // (a round of another replica may have sent the checkpoint back, T12)
    run?: ExclusiveRun,
  ): Promise<boolean> {
    const provider = this.eventProvider(chainId);
    const fromBlock = (await this.getLastPolledBlockNumber(chainId)) + 1;
    if (!fromBlock) {
      this.logger.warn(`chainId ${chainId} poll: invalid fromBlock`);
      return false;
    }

    let latestBlock: number;
    try {
      // reorg / node-lag margin (EVENT_POLLER_CONFIRMATIONS, default 5)
      latestBlock =
        (await this.eventPollerDao.getLatestBlockNumber(chainId)) -
        env.pollerConfirmations();
    } catch (err) {
      this.logger.warn(`chain ${chainId} RPC Error: ${err.message}`);
      this.rpcHandlerService.switchRpcIndex(chainId, RpcEnd.event);
      return false;
    }

    // Events an operator re-queued from the dead letters are behind the
    // progress: tried on every round, also when the poller has caught up with
    // the head (G17: they were only tried when there were new blocks).
    await this.retryRequeued(chainId, provider, seaportAddresses, fromBlock - 1);

    if (!latestBlock) {
      this.logger.warn(`chainId ${chainId} poll: invalid latestBlock`);
      return false;
    }

    // T12: ranges read once are read again once they are deeper; a range
    // whose second answer differs sends the read checkpoint back
    if (await this.confirmFinality(chainId, seaportAddresses, fromBlock - 1, latestBlock, run)) {
      return false;
    }
    // review 7 Y6: a saved progress above the head is said loudly (and
    // never moved here)
    reportProgressAhead(this.logger, 'Seaport poller', chainId, fromBlock - 1, latestBlock + env.pollerConfirmations());
    if (latestBlock < fromBlock) {
      // caught up with the chain head
      return true;
    }

    let toBlock =
      fromBlock + pollingBatch <= latestBlock
        ? fromBlock + pollingBatch
        : latestBlock;
    // far behind: at most EVENT_POLLER_MAX_CATCH_BLOCK_NUMBER blocks per round
    if (latestBlock - fromBlock > 2000) {
      const maxCatchBlockNumber =
        +this.configService.get('EVENT_POLLER_MAX_CATCH_BLOCK_NUMBER') ||
        pollingBatch;
      toBlock = fromBlock + Math.min(maxCatchBlockNumber, pollingBatch);
    }

    let events: ethers.Event[];
    try {
      events = await this.getSeaportEvents(
        chainId,
        provider,
        seaportAddresses,
        fromBlock,
        toBlock,
      );
    } catch (err) {
      // nothing is saved: the range is read again (S11: also when the node
      // that answered had not reached toBlock)
      this.reportRangeFailure(chainId, fromBlock, toBlock, err);
      this.rpcHandlerService.switchRpcIndex(chainId, RpcEnd.event);
      return false;
    }
    this.rangeFailures.delete(chainId);

    if (events.length === 0) {
      run?.check();
      await this.rangeReads(chainId).record(firstRead([], fromBlock, toBlock));
      run?.check(); // B10: the lock may be lost during any await
      await this.saveProgress(chainId, toBlock);
      this.logger.debug(
        `chainId ${chainId} poll: Skip from Block ${fromBlock} to Block ${toBlock}`,
      );
      return true;
    }
    this.logger.debug(
      `chainId ${chainId} poll: ${events.length} Seaport events from Block ${fromBlock} to Block ${toBlock}`,
    );

    // Every handler is safe to repeat (OrderStateService), so an event that
    // fails is tried again on a later round, with backoff; progress stops
    // in front of the first block that has one. A failure of the RPC endpoint
    // is retried for as long as it takes; after EVENT_POLLER_MAX_ATTEMPTS
    // failures of the handler itself the event is parked in
    // poller_dead_letter and no longer holds the poller up
    // (common/utils/poller-retry.ts).
    const round = await applyRound(
      events.map((event) => this.toPollerEvent(event)),
      (pollerEvent) => this.handleEvent(chainId, pollerEvent.item),
      this.pollerDeadLetterDao.storeFor('seaport', chainId),
      {
        concurrency: 5,
        logger: this.logger,
        label: `Seaport poller (chain ${chainId})`,
        stallAfter: env.pollerStallAlertAfter(),
      },
    );
    const done = progressAfterRound(toBlock, round.blocked);
    if (round.blocked.length > 0) {
      this.logger.error(
        `chainId ${chainId} poll: ${round.blocked.length} events not applied yet, retrying from block ${done + 1}`,
      );
    }
    // U9: sale / cancel rows of a transaction this read applied completely
    // whose log index the read did not answer (re-mined after a reorg)
    run?.check();
    await this.deleteSupersededRows(
      chainId,
      events,
      new Set(round.applied.map((event) => event.key)),
    );
    if (done >= fromBlock) {
      // what this read answered, for its second read (before the progress)
      run?.check();
      await this.rangeReads(chainId).record(
        firstRead(events as unknown as LogIdentity[], fromBlock, done),
      );
      run?.check();
      await this.saveProgress(chainId, done);
    }
    return round.blocked.length === 0;
  }

  /**
   * U9 (review 4, decision 11): a transaction re-mined by a reorg inside the
   * confirmation window can carry its Seaport logs at other log indexes; its
   * fill / cancel is applied again under the new index (the rows are unique
   * per log). For every transaction of this read whose events were ALL
   * applied in this round, the rows of the same transaction and order with
   * a log index this read did not answer are deleted (SeaportOrderHistoryDao
   * .deleteSupersededEventRows). A block holds all logs of its transactions
   * and the read covers whole blocks with every Seaport topic the history
   * is written from, so the read is complete for each transaction it names.
   * Model: specs/PollerProgress.tla "supersedeSale", S9 / S9a.
   */
  private async deleteSupersededRows(
    chainId: number,
    events: ethers.Event[],
    appliedKeys: Set<string>,
  ) {
    const byTx = new Map<string, { all: string[]; logs: { logIndex: number; orderHash: string }[] }>();
    for (const event of events) {
      const tx = `${event.transactionHash}`.toLowerCase();
      const entry = byTx.get(tx) ?? { all: [], logs: [] };
      byTx.set(tx, entry);
      entry.all.push(this.toPollerEvent(event).key);
      let parsed: ethers.utils.LogDescription;
      try {
        parsed = this.seaportInterface.parseLog(event);
      } catch {
        continue; // not decodable: it failed in the round and blocks the tx below
      }
      if (parsed.name === 'OrderFulfilled' || parsed.name === 'OrderCancelled') {
        entry.logs.push({
          logIndex: Number(event.logIndex),
          orderHash: `${parsed.args.orderHash}`,
        });
      }
    }
    for (const [tx, entry] of byTx) {
      if (entry.logs.length === 0 || !entry.all.every((key) => appliedKeys.has(key))) {
        continue;
      }
      const deleted = await this.seaportOrderHistoryDao.deleteSupersededEventRows(
        chainId,
        tx,
        entry.logs,
      );
      if (deleted.length > 0) {
        this.logger.warn(
          `chainId ${chainId}: tx ${tx} was re-mined (reorg inside the confirmation window): ${deleted.length} history row(s) of an earlier log index replaced`,
        );
      }
    }
  }

  /** poller_range_read of this chain (T12) */
  private rangeReads(chainId: number): RangeReadStore {
    return this.eventPollerDao.rangeReads('seaport', chainId);
  }

  // consecutive failed second reads (see rangeFailuresMap)
  private finalityFailuresMap?: Map<number, number>;

  /**
   * The second read of the ranges that are deep enough (T12,
   * common/utils/poller-logs.ts `confirmRanges`). Returns true when a range
   * differed and the read checkpoint went back (the round ends; the next one
   * reads that range again). A second read that fails is retried on the next
   * round; the first reads go on meanwhile (only the final checkpoint waits).
   */
  private async confirmFinality(
    chainId: number,
    seaportAddresses: string[],
    readCheckpoint: number,
    latestBlock: number,
    // U18: no finalisation / rewind once the round's job lock was lost
    run?: ExclusiveRun,
  ): Promise<boolean> {
    const failures = (this.finalityFailuresMap ??= new Map());
    let outcome: FinalityOutcome;
    try {
      outcome = await confirmRanges({
        batch: this.logSource(chainId),
        filters: seaportAddresses.map((address) => ({
          address,
          topics: this.eventFilter.topics,
        })),
        store: this.rangeReads(chainId),
        readCheckpoint,
        latestBlock,
        confirmations: env.pollerConfirmations(),
        rewind: (block) => this.saveProgress(chainId, block),
        check: () => run?.check(),
      });
    } catch (err) {
      if (err instanceof JobLockLostError) throw err;
      const count = (failures.get(chainId) ?? 0) + 1;
      failures.set(chainId, count);
      const message = `chain ${chainId} second read of a block range failed (${count} time(s) in a row), the final checkpoint waits: ${err.message}`;
      if (count >= env.pollerStallAlertAfter()) {
        this.logger.error(`STALLED Seaport poller finality: ${message}`);
      } else {
        this.logger.warn(message);
      }
      return false;
    }
    failures.delete(chainId);
    if (outcome.changed) {
      const { range, logCount } = outcome.changed;
      this.logger.error(
        `chainId ${chainId}: blocks ${range.fromBlock}-${range.toBlock} answered ${logCount} Seaport logs on the second read, ${range.logCount} (or other ones) on the first: the range is read and applied again`,
      );
      return true;
    }
    return false;
  }

  // consecutive failed range reads (a plain field would be missing in
  // instances made without the constructor, as the unit tests make them)
  private rangeFailuresMap?: Map<number, number>;
  private get rangeFailures(): Map<number, number> {
    return (this.rangeFailuresMap ??= new Map());
  }

  /** A range that could not be read: a warning, an error once it keeps failing (S17). */
  private reportRangeFailure(chainId: number, fromBlock: number, toBlock: number, err: Error) {
    const failures = (this.rangeFailures.get(chainId) ?? 0) + 1;
    this.rangeFailures.set(chainId, failures);
    const message = `chain ${chainId} blocks ${fromBlock}-${toBlock} not read (${failures} time(s) in a row), nothing saved: ${err.message}`;
    if (failures >= env.pollerStallAlertAfter()) {
      this.logger.error(`STALLED Seaport poller: ${message}`);
    } else {
      this.logger.warn(message);
    }
  }

  /**
   * The Seaport events of every configured address in the block range, in
   * chain order, read in one JSON-RPC batch together with the header of
   * `toBlock` (S11: a node that had not reached `toBlock` is an error, not
   * "no events"). Throws if anything could not be read: the whole range is
   * then read again on the next round.
   */
  async getSeaportEvents(
    chainId: number,
    provider: ethers.providers.Provider,
    seaportAddresses: string[],
    fromBlock: number,
    toBlock: number,
  ): Promise<ethers.Event[]> {
    this.rpcHandlerService.incrCounter('EventPollerService', 'getLogs', chainId);
    const logs = await getLogsUpTo(
      this.logSource(chainId),
      seaportAddresses.map((address) => ({
        address,
        topics: this.eventFilter.topics,
      })),
      fromBlock,
      toBlock,
    );
    return logs.map((log) => this.toEvent(log as ethers.providers.Log, provider));
  }

  private toEvent(
    log: ethers.providers.Log,
    provider: ethers.providers.Provider,
  ): ethers.Event {
    return {
      ...log,
      getBlock: () =>
        rpcRequest(`eth_getBlockByHash ${log.blockHash}`, async () => {
          const block = await provider.getBlock(log.blockHash);
          if (!block) {
            // the node does not know the block (behind, or another fork)
            throw new TransientRpcError(`block ${log.blockHash} not found on the node`);
          }
          return block;
        }),
    } as unknown as ethers.Event;
  }

  private toPollerEvent(event: ethers.Event): PollerEvent<ethers.Event> {
    return {
      key: `${event.transactionHash}:${event.logIndex}`,
      blockNumber: event.blockNumber,
      txHash: event.transactionHash,
      logIndex: event.logIndex,
      payload: {
        address: event.address,
        topics: event.topics,
        data: event.data,
        blockNumber: event.blockNumber,
        blockHash: event.blockHash,
        transactionHash: event.transactionHash,
        transactionIndex: event.transactionIndex,
        logIndex: event.logIndex,
      },
      item: event,
    };
  }

  /**
   * Applies the events an operator re-queued (a parked row set back to
   * 'retrying'). They are behind the poller's progress, so they do not hold
   * it up; a failure of the handler counts as another attempt and may park
   * them again.
   */
  private async retryRequeued(
    chainId: number,
    provider: ethers.providers.Provider,
    seaportAddresses: string[],
    upToBlock: number,
  ) {
    const rows = await this.pollerDeadLetterDao.requeued(
      'seaport',
      chainId,
      upToBlock,
    );
    if (rows.length === 0) return;
    const round = await applyRound(
      rows.map((row) =>
        this.toPollerEvent(
          this.toEvent(row.payload as ethers.providers.Log, provider),
        ),
      ),
      async (pollerEvent) => {
        if (!seaportAddresses.includes(`${pollerEvent.item.address}`.toLowerCase())) {
          throw new Error(
            `re-queued event ${pollerEvent.key} is from ${pollerEvent.item.address}, not a configured Seaport`,
          );
        }
        await this.handleEvent(chainId, pollerEvent.item);
      },
      this.pollerDeadLetterDao.storeFor('seaport', chainId),
      {
        concurrency: 1,
        logger: this.logger,
        label: `Seaport poller (chain ${chainId}, re-queued)`,
        stallAfter: env.pollerStallAlertAfter(),
      },
    );
    for (const event of round.applied) {
      this.logger.log(
        `chainId ${chainId}: re-queued event ${event.key} (block ${event.blockNumber}) applied`,
      );
    }
  }

  async handleEvent(chainId: number, event: ethers.Event) {
    const parsedEvent = this.seaportInterface.parseLog(event);

    const eventName = parsedEvent.name;
    this.logger.log(`eventName ${eventName} ${parsedEvent.args.toString()}`);

    // Saves the work of handling the same log again within 30 s (a batch that
    // is polled again because another of its events failed). Written only
    // after the handler succeeded: it means "applied", not "seen".
    const eventKey = `event:${chainId}:${event.transactionHash}:${event.logIndex}`;
    if (await this.cacheService.getCache(eventKey)) {
      this.logger.log(
        `eventName ${eventName} ${parsedEvent.args} have been handled`,
      );
      return;
    }

    await this.applyEvent(chainId, parsedEvent, event);
    await this.cacheService.setCache(eventKey, true, 30);
  }

  private async applyEvent(
    chainId: number,
    parsedEvent: ethers.utils.LogDescription,
    event: ethers.Event,
  ) {
    const eventName = parsedEvent.name;

    // CounterIncremented(newCounter, offerer) voids the orders the offerer
    // signed on this Seaport with a lower counter (statechart T5)
    if (eventName === 'CounterIncremented') {
      await this.orderStateService.cancelAllOf(
        parsedEvent.args.offerer,
        chainId,
        {
          newCounter: parsedEvent.args.newCounter.toString(),
          exchangeAddress: event.address,
        },
      );
      return;
    }

    const dbOrder = await this.seaportOrderRepository.findOne({
      attributes: ['id'],
      where: {
        hash: parsedEvent.args.orderHash,
        chainId: chainId,
      },
    });

    // 不處理不是我們 DB 的訂單記錄
    if (!dbOrder) {
      this.logger.log(
        `chainId ${chainId} poll: orderHash ${parsedEvent.args.orderHash} is not exist in database order`,
      );
      return;
    }

    if (eventName === 'OrderFulfilled') {
      const txHash = event.transactionHash;
      const exchangeAddress = event.address.toLowerCase();
      const orderFulfilledResponse: OrderFulfilledResponse = {
        orderHash: parsedEvent.args.orderHash,
        offerer: parsedEvent.args.offerer,
        zone: parsedEvent.args.zone,
        recipient: parsedEvent.args.recipient,
        offer: parsedEvent.args.offer,
        consideration: parsedEvent.args.consideration,
      };
      const block = await event.getBlock();
      const blockTime = new Date(block.timestamp * 1000);

      await this.orderService.handleOrderFulfilledEvent(
        txHash,
        exchangeAddress,
        orderFulfilledResponse,
        chainId,
        blockTime,
        event.logIndex,
        null,
        null,
        // Seaport's state is read from a node that has reached this block
        event.blockNumber,
      );
    } else if (eventName === 'OrderCancelled') {
      const txHash = event.transactionHash;
      const orderCancelledResponse: OrderCancelledResponse = {
        orderHash: parsedEvent.args.orderHash,
        offerer: parsedEvent.args.offerer,
        zone: parsedEvent.args.zone,
      };
      const blockTime = new Date((await event.getBlock()).timestamp * 1000);

      await this.orderService.handleOrderCancelledEvent(
        txHash,
        blockTime,
        orderCancelledResponse,
        chainId,
        event.logIndex,
        null,
        null,
        event.blockNumber,
      );
    } else if (eventName === 'OrderValidated') {
      await this.updateValidatedOrder(parsedEvent.args.orderHash, chainId);
    }
  }

  async updateValidatedOrder(orderHash: string, chainId: number) {
    const updatedCount = await this.orderStateService.markValidated(
      orderHash,
      chainId,
    );
    await this.seaportOrderHistoryDao.updateOrderHistoryStatus(
      { orderHash: orderHash, chainId: chainId },
      OrderStatus.VALIDATED,
    );
    return updatedCount;
  }
}
