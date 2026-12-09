/**
 * RED run of review 8 Z5 (not part of the suite): the as-found start-up of
 * OrderShapeSweepService (review 7) - `onApplicationBootstrap` ran each step
 * ONCE per process start; the repair step was
 *   repairSignedItemOrder() -> runExclusive('signed-item-order-repair', 60 s)
 *   -> lock held: log "running on another replica (job lock held); skipped
 *   here", return { skipped: true }; the hash check and the sweep were then
 *   skipped too, and nothing ran any of them again before the next start.
 * The shim calls exactly that once (the method keeps its as-found lock
 * semantics). Run:
 *   cd apps/server && TEST_POSTGRES_PORT=15732 TEST_REDIS_PORT=16679 NODE_ENV=test \
 *     npx jest --config jest.db.config.js --rootDir . --roots <this dir> --roots src \
 *     z5-asfound-bootstrap
 */
import { startupScenario } from '@/core/order-shape/order-shape-sweep.startup.dbtest';

startupScenario('Z5 AS FOUND: start-up repair after a restart within the lock TTL (once per start)', async (service) => {
  await service.repairSignedItemOrder();
});
