import { env } from '@/configuration/env';
import { getNftWhitelist } from './nft-whitelist';

export interface Project {
  address: string;
  name: string;
  slug: string;
  sample: number;
  start: number;
  end: number;
}

/** Bad configuration must not confer a badge on a different contract. */
export const curatedProjects = (): Project[] => {
  const raw = env.curatedProjects();
  if (!raw) return [];
  const whitelist = getNftWhitelist();
  const projects = JSON.parse(raw);
  if (!Array.isArray(projects) || projects.length !== whitelist.length || projects.length > 50 ||
      new Set(projects.map(p => p.address)).size !== projects.length) {
    throw new Error('Curated projects must match the whitelist');
  }
  return projects.map(({ address, name, slug, sample }) => {
    const entry = whitelist.find(w => w.address === address);
    const range = entry?.ranges[0];
    if (!range || entry.ranges.length !== 1 || !/^0x[a-f0-9]{40}$/.test(address) ||
        !/^[a-z0-9-]{1,80}$/.test(slug) || !name || !Number.isSafeInteger(sample) ||
        sample < range.start || sample > range.end || range.end - range.start >= 100000) {
      throw new Error('Invalid curated project or range');
    }
    return { address, name, slug, sample, ...range };
  });
};

export const curatedIdentity = (address: string) => {
  const project = curatedProjects().find(p => p.address === address?.toLowerCase());
  return project ? { name: project.name, isVerified: true } : {};
};

export const CHUNK_SIZE = 50;
export function* backfillChunks(projects: Project[]) {
  // Keep a checkpoint per chunk. An unavailable URI must not block later chunks.
  for (let offset = 0; projects.some(p => p.start + offset <= p.end); offset += CHUNK_SIZE) {
    for (const { address, start, end } of projects) {
      if (start + offset <= end) {
        yield { address, start: start + offset, end: Math.min(end, start + offset + CHUNK_SIZE - 1) };
      }
    }
  }
}
