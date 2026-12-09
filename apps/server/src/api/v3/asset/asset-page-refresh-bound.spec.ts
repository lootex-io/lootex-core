/**
 * Review 4 (W8 handoff H2): `GET assets/:chain/:contract/:tokenId` declared
 * 10 order re-checks for the runtime read-only guard, but importing a
 * missing asset revalidates up to REVALIDATE_LISTINGS_MAX (50) open listings
 * on top of the asset page's 10: the declared bound was below the work.
 */
import 'reflect-metadata';
import { readFileSync } from 'fs';
import { join } from 'path';
import { HTTP_SAFETY_METADATA } from '@/common/decorators/http-safety.decorator';
import {
  ASSET_IMPORT,
  ORDER_REVALIDATION,
  refreshScope,
  times,
} from '@/common/read-only/refresh-scopes';
import { REVALIDATE_LISTINGS_MAX } from '@/core/order-state/order-state.service';
import { AssetController } from './asset.controller';

declare const describe: any, it: any, expect: any;

describe('GET assets/:chain/:contract/:tokenId declared write bound (W8 H2)', () => {
  it('covers the import revalidation cap plus the page re-checks', () => {
    const safety = Reflect.getMetadata(
      HTTP_SAFETY_METADATA,
      AssetController.prototype.getAssetByParams,
    );
    const needed = refreshScope(
      1,
      ASSET_IMPORT,
      times(10 + REVALIDATE_LISTINGS_MAX, ORDER_REVALIDATION),
    ).maxRows;
    expect(safety.writes.maxRows).toBeGreaterThanOrEqual(needed);
  });

  it('the import path passes REVALIDATE_LISTINGS_MAX as its cap', () => {
    const dao = readFileSync(join(__dirname, '../../../core/dao/asset-dao.ts'), 'utf8');
    expect(dao).toMatch(/revalidateListingsOfAsset\([\s\S]{0,200}max: REVALIDATE_LISTINGS_MAX/);
  });
});
