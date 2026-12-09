/**
 * Review 8, class rule A2 (coordinator's spec, CLASS A): infrastructure
 * errors have their own types (common/errors/infrastructure-errors.ts) and
 * are NEVER converted into a domain verdict. This guard scans every `catch`
 * on the decision / derived-data paths (A2_SCOPE) and fails on one that
 * catches broadly - no classifier call, no `instanceof` narrowing, no
 * `if (…error…) throw`, not ending in a rethrow - and then writes state,
 * nulls a pointer / assigns a fallback, returns a value, throws a 4xx or a
 * new error that drops the caught one
 * (infrastructure-catch.ts says exactly what counts).
 *
 * A site that is right to do so goes into EXEMPT with the reason; a stale
 * exemption (no such site any more) fails too. Model:
 * specs/OrderLifecycle.tla S10_InfraErrorChangesNothing ("infraNoVerdict");
 * verification/invariants.md S10.
 *
 * When it was first switched on (2026-12-08, after the Z11 fix of
 * OrderDao.getBestCollectionOffer, whose as-found form is the first snippet
 * below) it reported 24 sites: 13 fixed (W2), 11 exempted below; see
 * verification/evidence/2026-12-08-review-fixes-8/notes/W2.md.
 */
import { readFileSync, readdirSync, statSync } from 'fs';
import { join, relative } from 'path';
import { A2_SCOPE, CatchHit, scanCatches } from './infrastructure-catch';

declare const describe: any, it: any, expect: any;

const SRC = join(__dirname, '../..');

const sources = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return name.endsWith('.ts') && !/\.(spec|dbtest|e2e-spec|d)\.ts$/.test(name) ? [path] : [];
  });

const scanScope = (): CatchHit[] =>
  A2_SCOPE.flatMap((dir) => sources(join(SRC, dir))).flatMap((path) =>
    scanCatches(relative(SRC, path), readFileSync(path, 'utf8')),
  );

/** key (`file#function#n`) -> why this catch may decide from any error */
const EXEMPT: Record<string, string> = {
  'core/order-shape/order-shape-sweep.service.ts#OrderShapeSweepService.collectionOfferTarget#1':
    "'unknown' is not a verdict: the order is kept and its target checked again at the next start",
  'api/v3/order/order.service.ts#OrderService.syncExpiredOrders#1':
    'cron outcome flag (false = the sweep did not run); nothing is written, the next tick runs it again',
  'api/v3/order/order.service.ts#OrderService.syncSeaportOrderByTxHash#1':
    "PUT orders/sync: the answer line says the log was NOT applied now; nothing is written, the pollers apply the event (model OrderLifecycle HFail, client)",
  'api/v3/asset/asset.service.ts#AssetService.updateAssetOwners#1':
    'the optional third-party NFT API (AGENTS.md: optional services degrade quietly): falls back to counting the holders in the database',
  'microservice/currency-price/currency.price.service.ts#CurrencyTasksService.updatePrices#1':
    'the optional price feed: a flag for logging once; prices stay as they were',
  'microservice/event-poller/event-poller.service.ts#EventPollerService.evmPoll#1':
    'poller round outcome (false = nothing saved, the range is read again next round; model PollerProgress)',
  'microservice/event-poller/event-poller.service.ts#EventPollerService.pollRound#1':
    'poller round outcome: the head could not be read, nothing saved (model PollerProgress)',
  'microservice/event-poller/event-poller.service.ts#EventPollerService.pollRound#2':
    'poller round outcome: the range could not be read, nothing saved (S11; model PollerProgress)',
  'microservice/event-poller-nft-transfer/event-poller-nft-transfer.service.ts#EventPollerNftTransferService._evmPoll#1':
    'poller round outcome: the checkpoint could not be read, nothing saved',
  'microservice/event-poller-nft-transfer/event-poller-nft-transfer.service.ts#EventPollerNftTransferService._evmPoll#3':
    'an in-memory failure counter (Map.set) for the stall alert; nothing saved, the range is read again',
  'microservice/event-poller-nft-transfer/event-poller-nft-transfer.service.ts#EventPollerNftTransferService.syncTransferredAsset#1':
    'used only by handleEvent, i.e. scripts/backfill_smart.ts; the poller applies events through the throwing variant',
};

describe('A2: a catch on a decision path never turns an infrastructure error into a verdict', () => {
  const hits = scanScope();

  it('every catch that decides from any error is exempted with a reason', () => {
    const offenders = hits
      .filter((hit) => !EXEMPT[hit.key])
      .map((hit) => `${hit.key} (line ${hit.line}): ${hit.verdict} | ${hit.text}`);
    expect(offenders).toEqual([]);
  });

  it('no exemption is stale', () => {
    const keys = new Set(hits.map((hit) => hit.key));
    expect(Object.keys(EXEMPT).filter((key) => !keys.has(key))).toEqual([]);
    for (const reason of Object.values(EXEMPT)) expect(reason.length).toBeGreaterThan(20);
  });

  it('covers the decision paths named by the rule', () => {
    const files = new Set(A2_SCOPE.flatMap((dir) => sources(join(SRC, dir))).map((p) => relative(SRC, p)));
    for (const expected of [
      'core/dao/order-dao.ts',
      'core/order-state/order-state.service.ts',
      'api/v3/order/order.service.ts',
      'api/v3/auth/auth.service.ts',
      'api/v3/collection/collection.service.ts',
      'api/v3/asset/asset.service.ts',
      'core/order-shape/order-shape-sweep.service.ts',
      'tasks/order-sync/order.sync.service.ts',
      'microservice/event-poller/event-poller.service.ts',
    ]) {
      expect(files.has(expected)).toBe(true);
    }
  });

  describe('sees what it is meant to see', () => {
    const scan = (body: string) => scanCatches('x.ts', `class C {\n async m() {\n${body}\n}\n}`);

    it('Z11 as found: the re-check failure became "unknown", the outer catch-all answered none', () => {
      const asFound = scan(`
        try {
          const state = await this.orderStateService.revalidateThrottled(bestId).catch((error) => {
            this.logger.warn('revalidate failed');
            return 'unknown' as const;
          });
          if (!seaportOrder) {
            collection.bestCollectionOfferOrderId = null;
            await collection.save();
          }
        } catch (e) {
          this.logger.error(e);
          return none;
        }`);
      expect(asFound.map((h) => h.verdict)).toEqual([
        expect.stringMatching(/^returns 'unknown'/),
        expect.stringMatching(/^returns none/),
      ]);
    });

    it('the shapes of a verdict', () => {
      const verdicts = [
        `try { await a(); } catch (e) { await this.repo.update({ x: null }, {}); }`,
        `try { await a(); } catch { row.pointer = null; }`,
        `try { await a(); } catch (e) { await this.cache.setCache(k, 'NONE', 60); }`,
        `try { await a(); } catch (e) { return false; }`,
        `try { await a(); } catch (e) { throw new HttpException('not found', 404); }`,
        `try { await a(); } catch (e) { throw new BadRequestException('wrong'); }`,
        `const v = await a().catch(() => null);`,
        `const v = await a().catch(() => ({ none: true }));`,
        `await a().catch(() => this.repo.destroy({ where: {} }));`,
        `try { await a(); } catch (e) { throw new Error('Currency not found'); }`,
      ];
      for (const body of verdicts) expect(scan(body)).toHaveLength(1);
    });

    it('what lets an infrastructure error through, or decides nothing', () => {
      const fine = [
        `try { await a(); } catch (e) { rethrowInfrastructure(e); return false; }`,
        `try { await a(); } catch (e) { if (isInfrastructureError(e)) throw e; return false; }`,
        `try { await a(); } catch (e) { if (!(e instanceof DomainError)) throw e; return false; }`,
        `try { await a(); } catch (e) { if (e.code !== '23505') throw e; return false; }`,
        `try { await a(); } catch (e) { this.logger.warn(e); throw e; }`,
        `try { await a(); } catch (e) { throw asUnavailable('x', e); }`,
        `try { await a(); } catch (e) { throw new Error('x failed', { cause: e }); }`,
        `try { await a(); } catch (e) { throw new HttpException('try again', 503); }`,
        `try { await a(); } catch (err) { this.logger.error(err); return Promise.reject(err); }`,
        `try { await a(); } catch (e) { lastError = e; }`,
        `try { await a(); } catch (e) { this.logger.warn(e); }`,
        `try { JSON.parse(x); } catch { return null; }`,
        `await a().catch((e) => this.logger.warn(e));`,
        `const v = await a().catch((e) => { rethrowInfrastructure(e); return null; });`,
      ];
      for (const body of fine) expect(scan(body)).toEqual([]);
    });
  });
});
