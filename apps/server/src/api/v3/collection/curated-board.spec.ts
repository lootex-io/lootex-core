import { marketTotals, compareVolume, parseVolumes, summarizeProgress } from './curated-board';
import { backfillChunks, Project } from '@/common/utils/curated-projects';

const project: Project = {
  address: '0x' + 'a'.repeat(40), slug: 'example', name: 'Example', start: 100, end: 205, sample: 101,
};

describe('curated directory', () => {
  it('round robins independent ranges and clamps the final chunk', () => {
    const other = { ...project, address: '0x' + 'b'.repeat(40), start: 1, end: 3 };
    expect([...backfillChunks([project, other])].map(p => [p.address, p.start, p.end])).toEqual([
      [project.address, 100, 149], [other.address, 1, 3], [project.address, 150, 199], [project.address, 200, 205],
    ]);
  });

  it('does not count a sample as a chunk or a scan marker as an import checkpoint', () => {
    const row = (key: string, block: number) => ({
      project_name: key, last_polled_block: block, updated_at: '2026-12-13',
    });
    const state = summarizeProgress([project], [
      row('NFT_Transfer_demo', 998),
      row(`NFT_RangeSync_5_${project.address}_101_101`, 101),
      row(`NFT_Scanned_5_${project.address}_100_149`, 149),
      row(`NFT_RangeSync_5_${project.address}_100_149`, 119),
      row(`NFT_RangeSync_5_${project.address}_200_205`, 205),
    ], 5, 'demo').get(project.address);
    expect(state).toMatchObject({ scanned: 56, total: 106, pendingChunks: 1, transferBlock: 998 });
  });

  it('keeps unavailable volume below zero and breaks ties by name', () => {
    const rows = [null, 0, 4, 5, 4].map((openSeaVolume, i) => ({ openSeaVolume, name: 'EDCBA'[i] }));
    expect(rows.sort(compareVolume).map(r => r.name)).toEqual(['B', 'A', 'C', 'D', 'E']);
  });

  it('only compares non-negative ETH amounts and actual sale counts', () => {
    const item = { interval: 'one_day', volume: 0, volume_symbol: 'ETH', sales: 0 };
    expect(parseVolumes({ intervals: [item] }).get('one_day')).toEqual({ volume: 0, sales: 0 });
    for (const change of [{ volume: -1 }, { volume_symbol: 'USD' }, { volume: null }, { sales: -1 }]) {
      expect(parseVolumes({ intervals: [{ ...item, ...change }] }).size).toBe(0);
    }
  });
});

it('labels only available ETH floors and valid owner counts', () => {
  expect(marketTotals({ floor_price_symbol: 'ETH', floor_price: 2.5, num_owners: 341 }))
    .toEqual({ floor: 2.5, owners: 341 });
  for (const total of [undefined, { floor_price_symbol: 'USD', floor_price: 3, num_owners: -1 },
    { floor_price_symbol: 'ETH', floor_price: 0, num_owners: 2.2 }]) {
    expect(marketTotals(total)).toEqual({ floor: null, owners: null });
  }
});
