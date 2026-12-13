import { byteaTextSql } from '@/core/dao/castable';
import { Logger } from '@nestjs/common';
import { inBackground } from '@/common/utils/background';
import { safeFetchJson } from '@/common/safe-fetch/safe-fetch';
import { ActiveChainConfig } from '@/common/utils/chain.config';
import { backfillChunks, Project } from '@/common/utils/curated-projects';
import { QueryTypes } from 'sequelize';
import { Sequelize } from 'sequelize-typescript';

type Volume = { volume: number; sales: number };
type Snapshot = { floor: number | null; owners: number | null; at: number; intervals: Map<string, Volume> };
type Artwork = { logo?: string; banner?: string };
const artwork = new Map<string, Artwork>();
const media = (url: unknown) => typeof url === 'string' && url.length < 2048 &&
  /^https:\/\/(?:[a-z0-9-]+\.)?seadn\.io\//i.test(url) ? url : undefined;
const snapshots = new Map<string, Snapshot>();
const intervals = new Map([['one_day', 'one_day'], ['one_week', 'seven_day'], ['one_month', 'thirty_day']]);
let nextRefresh = 0;
let refreshing = false;

export function marketTotals(total: any) {
  return {
    floor: total?.floor_price_symbol === 'ETH' && Number.isFinite(total.floor_price) && total.floor_price > 0
      ? total.floor_price : null,
    owners: Number.isSafeInteger(total?.num_owners) && total.num_owners >= 0 ? total.num_owners : null,
  };
}

export function parseVolumes(data: any) {
  const result = new Map<string, Volume>();
  if (!Array.isArray(data?.intervals)) return result;
  for (const row of data.intervals) {
    if (row?.volume_symbol === 'ETH' && Number.isFinite(row.volume) && row.volume >= 0 &&
        Number.isSafeInteger(row.sales) && row.sales >= 0) {
      result.set(row.interval, { volume: row.volume, sales: row.sales });
    }
  }
  return result;
}

// A read can start one bounded refresh per process, never one per visitor.
// No private RPC, authorization header or visitor data goes to OpenSea.
async function refresh(projects: Project[]) {
  if (refreshing || Date.now() < nextRefresh) return;
  refreshing = true;
  try {
    for (const { slug } of projects) {
      const cached = snapshots.get(slug);
      if (cached && Date.now() - cached.at < 5 * 60_000) continue;
      try {
        const data = await safeFetchJson(`https://api.opensea.io/api/v2/collections/${slug}/stats`, {
          maxBytes: 64000, maxRedirects: 0, timeoutMs: 5000,
        });
        const values = parseVolumes(data);
        if (values.size) snapshots.set(slug, { at: Date.now(), intervals: values, ...marketTotals(data.total) });
      } catch {
        // Missing stats stay unavailable. Never substitute a local sale or zero.
      }
      await new Promise(resolve => setTimeout(resolve, 1100));
    }
    for (const { slug, address } of projects) {
      if (artwork.has(slug)) continue;
      try {
        const info = await safeFetchJson(`https://api.opensea.io/api/v2/collections/${slug}`, {
          maxBytes: 256000, maxRedirects: 0, timeoutMs: 5000,
        });
        if (info?.contracts?.some(c => c.chain === 'ethereum' && c.address?.toLowerCase() === address)) {
          artwork.set(slug, { logo: media(info.image_url), banner: media(info.banner_image_url) });
        }
      } catch {
        // A failed cover lookup never hides the contract or its statistics.
      }
      await new Promise(resolve => setTimeout(resolve, 1100));
    }
  } finally {
    nextRefresh = Date.now() + (projects.some(p => !snapshots.has(p.slug)) ? 60_000 : 5 * 60_000);
    refreshing = false;
  }
}

type Progress = { project_name: string; last_polled_block: number; updated_at: string };
export function summarizeProgress(projects: Project[], rows: Progress[], chainId: number, chainName: string) {
  const byKey = new Map(rows.map(row => [row.project_name, row]));
  const transfers = byKey.get('NFT_Transfer_' + chainName);
  const progress = new Map(projects.map(p => [p.address, {
    total: p.end - p.start + 1, scanned: 0, pendingChunks: 0,
    transferBlock: transfers?.last_polled_block ?? null,
    transferUpdatedAt: transfers?.updated_at ?? null,
    lastScanAt: null as string | null,
  }]));
  for (const { address, start, end } of backfillChunks(projects)) {
    const key = `${chainId}_${address}_${start}_${end}`;
    const done = byKey.get('NFT_RangeSync_' + key);
    const visited = byKey.get('NFT_Scanned_' + key);
    const state = progress.get(address);
    if (!visited && done?.last_polled_block !== end) continue;
    state.scanned += end - start + 1;
    if (done?.last_polled_block !== end) state.pendingChunks++;
    const at = (visited || done).updated_at;
    if (!state.lastScanAt || at > state.lastScanAt) state.lastScanAt = at;
  }
  return progress;
}

export const compareVolume = (a: { openSeaVolume: number | null; name: string }, b: { openSeaVolume: number | null; name: string }) =>
  (b.openSeaVolume ?? -1) - (a.openSeaVolume ?? -1) || a.name.localeCompare(b.name);

export async function curatedBoard(db: Sequelize, projects: Project[], timeRange: string) {
  inBackground(new Logger('OpenSea'), 'volume refresh', refresh(projects));
  const chainId = ActiveChainConfig.id;
  const rows = await db.query<Progress>(
    `SELECT project_name, last_polled_block, updated_at FROM poller_progress_project
     WHERE chain_id = :chainId AND project_name LIKE 'NFT_%'`,
    { type: QueryTypes.SELECT, replacements: { chainId } },
  );
  const addressSql = byteaTextSql('c.address');
  const counts = await db.query<{ address: string; indexed: string; images: string }>(
    `SELECT ${addressSql} AS address, count(*) AS indexed, count(nullif(a.image_url, '')) AS images
       FROM asset a JOIN contract c ON c.id = a.contract_id
       WHERE a.chain_id = :chainId AND a.deleted_at IS NULL
         AND ${addressSql} IN (:addresses)
       GROUP BY c.address`,
    { type: QueryTypes.SELECT, replacements: { chainId, addresses: projects.map(p => p.address) } },
  );
  const progress = summarizeProgress(projects, rows, chainId, ActiveChainConfig.name);
  return projects.map(p => {
    const snapshot = snapshots.get(p.slug);
    const fresh = snapshot && Date.now() - snapshot.at < 3600000 ? snapshot : undefined;
    const value = fresh?.intervals.get(intervals.get(timeRange));
    const count = counts.find(c => c.address === p.address);
    return {
      contractAddress: p.address, name: p.name, isVerified: true,
      ...(artwork.get(p.slug)?.logo ? { logoImageUrl: artwork.get(p.slug).logo } : {}),
      openSeaBanner: artwork.get(p.slug)?.banner,
      openSeaSlug: p.slug, openSeaVolume: value?.volume ?? null,
      openSeaFloor: fresh?.floor ?? null, openSeaOwners: fresh?.owners ?? null,
      imageCount: Number(count?.images ?? 0),
      openSeaSales: value?.sales ?? null, volumeUpdatedAt: value ? snapshot.at : null,
      indexing: { ...progress.get(p.address), indexed: Number(count?.indexed ?? 0) },
    };
  }).sort(compareVolume);
}
