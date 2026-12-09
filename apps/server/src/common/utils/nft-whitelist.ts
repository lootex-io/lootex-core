import { ActiveChainConfig } from '@/common/utils/chain.config';
import { env } from '@/configuration/env';

export interface NftWhitelistEntry {
  address: string;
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
    const parts = item.trim().split(':');
    const address = parts[0].toLowerCase();
    if (!address) {
      continue;
    }
    const entry = entries.get(address) ?? { address, ranges: [] };
    entries.set(address, entry);
    if (parts.length === 3) {
      const start = parseInt(parts[1]);
      const end = parseInt(parts[2]);
      if (!isNaN(start) && !isNaN(end)) {
        entry.ranges.push({ start, end });
      }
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

/**
 * May an asset row be created for this contract? With a whitelist: only for
 * its collections. Without one (nothing is indexed by the poller): any.
 */
export const isImportableNftContract = (contractAddress: string): boolean => {
  const whitelist = getNftWhitelist();
  return (
    whitelist.length === 0 ||
    whitelist.some(
      (entry) => entry.address === `${contractAddress}`.toLowerCase(),
    )
  );
};
