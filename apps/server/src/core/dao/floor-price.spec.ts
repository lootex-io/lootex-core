/**
 * The floor definition (core/dao/floor-price.ts) is one module: the DB test
 * floor-price.dbtest.ts proves its result; this checks the text keeps the
 * rules that are not negotiable and that the callers use it.
 */
import * as fs from 'fs';
import * as path from 'path';
import { ActiveChainConfig } from '@/common/utils/chain.config';
import {
  COLLECTIONS_FLOOR_SQL,
  COLLECTION_FLOOR_SQL,
  FLOOR_LISTING_WHERE,
  floorReplacements,
} from './floor-price';
import { OFFERABLE_SO_SQL } from './offerable-order';

describe('collection floor SQL (decision 8, product owner 2026-12-08)', () => {
  it('active, unexpired, not shape-failing, native / wrapped currency only', () => {
    // review 4, U4: through THE offerable definition (core/dao/offerable-order.ts)
    expect(FLOOR_LISTING_WHERE).toContain(OFFERABLE_SO_SQL);
    expect(OFFERABLE_SO_SQL).toMatch(/"so"\."status" = 'active'/);
    expect(OFFERABLE_SO_SQL).toMatch(/"so"\."end_time" > /);
    expect(OFFERABLE_SO_SQL).toMatch(/shape_failing" = false/);
    expect(FLOOR_LISTING_WHERE).toMatch(/c\.is_wrapped = true/);
    expect(FLOOR_LISTING_WHERE).toMatch(/b\.chain_id = :floorChainId/);
  });

  it('no address literal; the chain comes from ActiveChainConfig', () => {
    for (const sql of [COLLECTION_FLOOR_SQL, COLLECTIONS_FLOOR_SQL]) {
      expect(sql).not.toMatch(/0x[0-9a-fA-F]{40}/);
    }
    expect(floorReplacements(1_000_000)).toEqual({
      floorChainId: ActiveChainConfig.id,
      now: 1000,
    });
  });

  it('the floor callers use this module', () => {
    const src = path.resolve(__dirname, '../..');
    const read = (f: string) => fs.readFileSync(path.join(src, f), 'utf8');
    expect(read('core/dao/asset-extra-dao.ts')).toMatch(/collectionFloorSql\(\)/);
    expect(read('core/dao/collection-dao.ts')).toMatch(/collectionFloorSql\(\)/);
    expect(read('api/v3/collection/collection.service.ts')).toMatch(/collectionsFloorSql\(\)/);
  });
});
