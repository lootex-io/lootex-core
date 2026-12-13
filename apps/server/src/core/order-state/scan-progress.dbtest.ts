import { connectTestDb } from '@/test-support/db';
import { OrderStateService } from './order-state.service';

declare const it: any, expect: any;

it('token IDs in range and scan checkpoints cannot become required chain blocks', async () => {
  const db = await connectTestDb();
  try {
    await db.transaction(async transaction => {
      const query = (sql: string, options = {}) => db.query(sql, { ...options, transaction });
      await query('CREATE TEMP TABLE poller_progress (chain_id integer, last_polled_block integer) ON COMMIT DROP');
      await query('CREATE TEMP TABLE poller_progress_project (chain_id integer, project_name text, last_polled_block integer) ON COMMIT DROP');
      await query("INSERT INTO poller_progress VALUES (5, 101)");
      await query(`INSERT INTO poller_progress_project VALUES
        (5, 'NFT_Transfer_demo', 103),
        (5, 'NFT_RangeSync_5_example_78000000_78000049', 78000032),
        (5, 'NFT_Scanned_5_example_78000000_78000049', 78000049)`);
      const service = Object.assign(Object.create(OrderStateService.prototype), {
        sequelize: { query }, observedCache: new Map(),
      });
      expect(await service.observedBlock(5)).toBe(103);
    });
  } finally {
    await db.close();
  }
});
