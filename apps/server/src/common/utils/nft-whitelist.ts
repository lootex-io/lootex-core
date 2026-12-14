import { ActiveChainConfig } from '@/common/utils/chain.config';
import { env } from '@/configuration/env';

export interface NftWhitelistEntry {
  address: string;
  /** Hard project boundary on a shared ERC-721. Independent of startup seeds. */
  scope?: { first: bigint; last: bigint };
  /** token id ranges to import on startup; empty = only transfers are tracked */
  ranges: { start: number; end: number }[];
}

/**
 * NFT_POLLER_WHITELIST_<CHAIN_NAME>: the collections this marketplace indexes.
 * Format: ADDRESS:START_ID:END_ID, ADDRESS2, ...
 */
export const parseNftWhitelist = (value?: string): NftWhitelistEntry[] => {
  const entries = new Map<string, NftWhitelistEntry>();
  for (const item of (value || '').split(',')) {
    const [seed, scope, ...extra] = item.trim().split('@');
    const parts = seed.split(':');
    const address = parts[0].toLowerCase();
    if (scope !== undefined) {
      const match = /^(\d{1,78})-(\d{1,78})$/.exec(scope);
      if (!match || extra.length || !/^0x[a-f0-9]{40}$/.test(address) ||
          entries.has(address) || ![1, 3].includes(parts.length)) {
        throw new Error('Invalid or duplicate scoped NFT whitelist entry');
      }
      const first = BigInt(match[1]);
      const last = BigInt(match[2]);
      if (first > last || last >= 2n ** 256n) throw new Error('Invalid NFT project bounds');
      entries.set(address, { address, ranges: [], scope: { first, last } });
    } else if (entries.get(address)?.scope) {
      throw new Error('Cannot mix scoped and unrestricted NFT whitelist entries');
    }
    if (!address) {
      continue;
    }
    const entry: NftWhitelistEntry = entries.get(address) ?? { address, ranges: [] };
    entries.set(address, entry);
    if (parts.length === 3) {
      const start = Number(parts[1]);
      const end = Number(parts[2]);
      // The range checkpoint lives in a PostgreSQL integer column.
      if (!/^\d+$/.test(parts[1]) || !/^\d+$/.test(parts[2])) {
        if (entry.scope) throw new Error('Invalid NFT project seed');
        continue; // legacy malformed seeds tracked transfers only
      }
      if (start > end || end > 2147483647 ||
          (entry.scope && (BigInt(start) < entry.scope.first || BigInt(end) > entry.scope.last))) {
        throw new Error('NFT seed outside the project or checkpoint range');
      }
      entry.ranges.push({ start, end });
    }
  }
  return [...entries.values()];
};

export const nftWhitelistEnvName = () =>
  `NFT_POLLER_WHITELIST_${ActiveChainConfig.name.toUpperCase()}`;

export const getNftWhitelist = (): NftWhitelistEntry[] =>
  parseNftWhitelist(env.nftWhitelist(nftWhitelistEnvName()));

/** True when a whitelist is configured and the contract is on it. */
export const isWhitelistedNftContract = (contractAddress: string): boolean =>
  getNftWhitelist().some(
    (entry) => entry.address === `${contractAddress}`.toLowerCase(),
  );

export const inProject = (scope: NftWhitelistEntry['scope'], tokenId?: string): boolean => {
  if (!scope) return true;
  if (!tokenId || !/^\d{1,78}$/.test(tokenId)) return false;
  const id = BigInt(tokenId);
  return id >= scope.first && id <= scope.last;
};

/** Without a token this checks whole-contract operations, including criteria offers. */
export const isImportableNftContract = (contractAddress: string, tokenId?: string): boolean => {
  const whitelist = getNftWhitelist();
  if (!whitelist.length) return true;
  const entry = whitelist.find((item) => item.address === contractAddress.toLowerCase());
  return !!entry && inProject(entry.scope, tokenId);
};
