/**
 * Review 3 (W6-handoff §6 / W4 B4): `GET explore/assets/simple` built
 * `… from asset_extra ae  where  limit …` whenever no filter applied (a
 * Postgres syntax error on every such call), never applied its sort or the
 * order joins the sort needs, and "counted" by selecting every matching id.
 */
import * as directory from '@/common/utils/curated-projects';
import { ExploreService } from './explore.service';

const serviceWith = () => {
  const sqls: string[] = [];
  const service = Object.assign(Object.create(ExploreService.prototype), {
    logger: { debug: jest.fn(), error: jest.fn(), warn: jest.fn() },
    collectionRepository: { findAll: jest.fn(async () => []) },
    contractRepository: { findAll: jest.fn(async () => []) },
    sequelizeInstance: {
      query: jest.fn(async (sql: string) => {
        sqls.push(sql);
        return /count\(\*\)/.test(sql) ? [{ count: '0' }] : [];
      }),
    },
    exploreCoreService: {
      findAssetsSimpleByIds: jest.fn(async () => []),
      findAssetsByIds: jest.fn(async () => []),
    },
  }) as ExploreService;
  return { service, sqls };
};

const base = { limit: 10, page: 1, chainId: undefined } as any;

describe('GET explore/assets/simple SQL (review 3)', () => {
  it('no filter: a well-formed statement (was `where  limit`)', async () => {
    const { service, sqls } = serviceWith();
    await service.assetsSimple({ ...base });
    // review 8: a paged read always ends its ORDER BY with the asset id (a
    // total order: pages neither repeat nor skip a row)
    expect(sqls[0]).toMatch(/where true order by ae\.asset_id asc limit :limit offset :offset$/);
    expect(sqls.join('\n')).not.toMatch(/where\s+(limit|order|$)/);
  });

  it('the count is a count, not every id', async () => {
    const { service, sqls } = serviceWith();
    await service.assetsSimple({ ...base, isCount: true, walletAddress: '0xab' });
    expect(sqls.some((s) => /select count\(\*\) as count/.test(s))).toBe(true);
    expect(sqls.filter((s) => /ae\.asset_id as id/.test(s) && !/limit :limit/.test(s))).toEqual([]);
  });

  it('a sort is applied, with the join it needs', async () => {
    const { service, sqls } = serviceWith();
    await service.assetsSimple({ ...base, chainId: '1868', sortBy: ['-likeCount'] });
    expect(sqls[0]).toMatch(/order by ae\.like_count DESC/);
    const listing = serviceWith();
    await listing.service.assetsSimple({ ...base, chainId: '1868', sortBy: ['bestListPrice'] });
    const sorted = listing.sqls.find((s) => /l_so\.price/.test(s));
    expect(sorted).toMatch(/inner join seaport_order l_so/);
  });
});

it('prefers available images only inside a curated price tie and keeps the final id sort', async () => {
  const projects = jest.spyOn(directory, 'curatedProjects').mockReturnValue([
    { name: 'Test', address: '0x' + 'a'.repeat(40), slug: 'test', start: 0, end: 10, sample: 0 },
  ]);
  try {
    const { service, sqls } = serviceWith();
    Object.assign(service, { collectionRepository: { findAll: async () => [{ id: 'test' }] } });
    const request = { ...base, collectionSlugs: ['test'], sortBy: ['bestListPrice'] };
    await service.assets(request);
    expect(sqls[0]).toContain('left join asset media on media.id = ae.asset_id');
    expect(sqls[0]).toContain("order by ae.best_listing_per_price ASC NULLS LAST,(nullif(media.image_url, '') is not null) desc,ae.asset_created_at DESC,ae.asset_id asc");
    projects.mockReturnValue([]);
    await service.assets(request);
    expect(sqls[1]).not.toContain('media.');
  } finally {
    projects.mockRestore();
  }
});
