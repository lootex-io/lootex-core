/* eslint-disable @typescript-eslint/no-var-requires */
import { randomBytes, randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import { ethers } from 'ethers';
import { QueryTypes } from 'sequelize';
import { Sequelize } from 'sequelize-typescript';
import { caching } from 'cache-manager';
import { CacheService } from '@/common/cache/cache.service';
import {
  Asset,
  AssetAsEthAccount,
  AssetExtra,
  Blockchain,
  Collection,
  Currency,
  SeaportOrder,
  SeaportOrderAsset,
  SeaportOrderHistory,
} from '@/model/entities';
import { AssetExtraDao } from '@/core/dao/asset-extra-dao';
import { SeaportOrderHistoryDao } from '@/core/dao/seaport-order-history-dao';
import { OrderStateService } from '@/core/order-state/order-state.service';
import { connectTestDb, deleteOrders } from '@/test-support/db';
import { ActiveChainConfig } from '@/common/utils/chain.config';
import { EIP_712_ORDER_TYPE } from '@/api/v3/order/constants';
import { StartupJobRunner } from '@/core/startup-jobs/startup-job-runner';
import { OrderShapeSweepService, STARTUP_JOBS } from './order-shape-sweep.service';

/**
 * Review 8, Z5 (class rule A4) against Postgres + Redis: the API process
 * that restarts while the job lock of the signed item order repair is still
 * held by the process it replaces (killed mid-step: no release; TTL 60 s,
 * shortened here) repairs the legacy order once the dead lock expires -
 * WITHOUT a further start. As found (OrderShapeSweepService
 * .onApplicationBootstrap of review 7, a shim in
 * verification/evidence/2026-12-08-review-fixes-8/notes/W3-asfound/)
 * the step was skipped ("running on another replica") and nothing retried.
 */
const redisStore = require('cache-manager-ioredis');
const wallet = new ethers.Wallet('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80');
const ZERO32 = `0x${'0'.repeat(64)}`;
const NATIVE = `0x${'0'.repeat(40)}`;
const hex = (bytes: number) => `0x${randomBytes(bytes).toString('hex')}`;

/** what a start of the API does with its start-up steps (as found: a shim; now: the runner) */
export type Bootstrap = (service: OrderShapeSweepService, cache: CacheService) => Promise<void>;

export const startupScenario = (label: string, bootstrap: Bootstrap) =>
  describe(label, () => {
    let sequelize: Sequelize;
    let sweep: OrderShapeSweepService;
    let cache: CacheService;
    let redis: any;
    const created: string[] = [];

    beforeAll(async () => {
      sequelize = await connectTestDb();
      for (const file of ['202612080080_signed_item_order_repair.sql', '202612080130_startup_job.sql']) {
        await sequelize.query(
          readFileSync(join(__dirname, '../../../../../db/migrations', file), 'utf8')
            .split('-- +goose Down')[0]
            .replace(/-- \+goose Statement(Begin|End)/g, ''),
        );
      }
      const cacheManager: any = caching({
        store: redisStore,
        host: process.env.TEST_REDIS_HOST ?? '127.0.0.1',
        port: Number(process.env.TEST_REDIS_PORT ?? 16379),
        password: process.env.TEST_REDIS_PASSWORD || undefined,
        ttl: 60,
      } as any);
      cache = new CacheService(cacheManager);
      redis = cacheManager.store.getClient();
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
      const orderState = new OrderStateService(
        SeaportOrder,
        SeaportOrderAsset,
        SeaportOrderHistory,
        sequelize,
        null,
        assetExtraDao,
        new SeaportOrderHistoryDao(SeaportOrderHistory),
        { delCache: async () => true, setIfAbsent: async () => true } as any,
      );
      sweep = new OrderShapeSweepService(SeaportOrder, Currency, orderState, cache);
    });

    afterAll(async () => {
      await deleteOrders(sequelize, created);
      await redis?.quit();
      await sequelize.close();
    });

    it('killed mid-repair, restarted within the lock TTL: the legacy order is repaired without a further restart', async () => {
      // a legacy listing (no item_index) the killed process had not reached
      const now = Math.floor(Date.now() / 1000);
      const parameters = {
        offerer: wallet.address,
        zone: NATIVE,
        offer: [{ itemType: 2, token: hex(20), identifierOrCriteria: '7', startAmount: '1', endAmount: '1' }],
        consideration: [
          { itemType: 0, token: NATIVE, identifierOrCriteria: '0', startAmount: '975', endAmount: '975', recipient: wallet.address },
          { itemType: 0, token: NATIVE, identifierOrCriteria: '0', startAmount: '25', endAmount: '25', recipient: hex(20) },
        ],
        orderType: 1,
        startTime: String(now - 60),
        endTime: String(now + 3600),
        zoneHash: ZERO32,
        salt: hex(32),
        conduitKey: ZERO32,
        counter: '0',
      };
      const hash = ethers.utils._TypedDataEncoder.hashStruct('OrderComponents', EIP_712_ORDER_TYPE, parameters);
      const order = await SeaportOrder.create({
        id: randomUUID(),
        offerer: wallet.address.toLowerCase(),
        signature: hex(65),
        hash,
        category: 'listing',
        orderType: 1,
        startTime: now - 60,
        endTime: now + 3600,
        status: 'cancelled',
        isFillable: false,
        isCancelled: true,
        isExpired: false,
        isValidated: false,
        totalOriginalConsiderationItems: 2,
        zone: NATIVE,
        zoneHash: ZERO32,
        counter: '0',
        conduitKey: ZERO32,
        salt: parameters.salt,
        exchangeAddress: hex(20),
        chainId: ActiveChainConfig.id,
        price: 1,
        perPrice: 1,
      });
      created.push(order.id);
      // stored in reverse: the repair must find the signed order
      const rows = [
        { side: 1, ...parameters.consideration[1] },
        { side: 1, ...parameters.consideration[0] },
        { side: 0, ...parameters.offer[0], recipient: null as string | null },
      ];
      for (const row of rows) {
        await sequelize.query(
          `INSERT INTO seaport_order_asset (id, seaport_order_id, side, item_type, token, identifier_or_criteria,
                                            start_amount, end_amount, recipient, available_amount, item_index)
           VALUES (:id, :orderId, :side, :itemType, convert_to(:token, 'UTF8'), convert_to(:idc, 'UTF8'),
                   convert_to(:amount, 'UTF8'), convert_to(:amount, 'UTF8'),
                   CASE WHEN :recipient::text IS NULL THEN NULL ELSE convert_to(:recipient, 'UTF8') END,
                   convert_to(:amount, 'UTF8'), NULL)`,
          {
            replacements: {
              id: randomUUID(),
              orderId: order.id,
              side: row.side,
              itemType: row.itemType,
              token: row.token.toLowerCase(),
              idc: row.identifierOrCriteria,
              amount: row.startAmount,
              recipient: row.recipient ? row.recipient.toLowerCase() : null,
            },
          },
        );
      }
      // the killed process's lock (60 s TTL in production, 3 s here)
      await redis.set('job-lock:signed-item-order-repair', 'token-of-the-killed-process', 'EX', 3);

      // the restarted process
      await bootstrap(sweep, cache);
      // no further restart: just time (the TTL, then the retry)
      const deadline = Date.now() + 12_000;
      let logged = false;
      while (Date.now() < deadline && !logged) {
        await new Promise((r) => setTimeout(r, 200));
        const [row] = (await sequelize.query(`SELECT outcome FROM order_signed_item_repair WHERE order_id = :id`, {
          replacements: { id: order.id },
          type: QueryTypes.SELECT,
        })) as { outcome: string }[];
        logged = row?.outcome === 'matched';
      }
      expect(logged).toBe(true);
      const unindexed = (await sequelize.query(
        `SELECT count(*)::int AS n FROM seaport_order_asset WHERE seaport_order_id = :id AND item_index IS NULL`,
        { replacements: { id: order.id }, type: QueryTypes.SELECT },
      )) as { n: number }[];
      expect(unindexed[0].n).toBe(0);
    }, 30000);
  });

let runner: StartupJobRunner | undefined;
afterAll(() => runner?.stop());

/** now: the repair job of OrderShapeSweepService, run by the StartupJobRunner (retry every 300 ms here, 30 s in production) */
startupScenario('Z5: start-up repair after a restart within the lock TTL (the job runner)', async (service, cache) => {
  const lines: string[] = [];
  runner = new StartupJobRunner({
    sequelize: (service as any).seaportOrderRepository.sequelize,
    locks: cache,
    logger: { log: (l) => lines.push(l), warn: (l) => lines.push(l), error: (l) => lines.push(l) },
    jobs: service.startupJobs().filter((job) => job.name === STARTUP_JOBS.repair),
  });
  runner.retryMs = 300;
  runner.start();
});
