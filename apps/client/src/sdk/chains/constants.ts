import * as viemChains from 'viem/chains';
import type { Chain as ViemChain } from 'viem/chains';

export type Chain = ViemChain & { shortName: string };

const DEFAULT_CHAIN_ID = 1868; // Soneium

const createChain = (
  chain: ViemChain,
  shortName: string,
  overrideRpcUrl?: string,
  overrideExplorerUrl?: string,
): Chain => {
  return {
    ...chain,
    shortName,
    ...(overrideRpcUrl && {
      rpcUrls: {
        default: {
          http: [overrideRpcUrl],
        },
      },
    }),
    ...(overrideExplorerUrl && {
      blockExplorers: {
        default: {
          name: 'Explorer',
          url: overrideExplorerUrl.replace(/\/$/, ''),
        },
      },
    }),
  };
};

const resolveActiveChain = (): Chain => {
  const chainId =
    Number(process.env.NEXT_PUBLIC_CHAIN_ID) || DEFAULT_CHAIN_ID;
  const chain = (Object.values(viemChains) as ViemChain[]).find(
    (chain) => chain.id === chainId,
  );

  if (!chain) {
    throw new Error(
      `NEXT_PUBLIC_CHAIN_ID=${chainId} is not a chain known to viem/chains`,
    );
  }

  return createChain(
    chain,
    // has to equal the server's CHAIN_SHORT_NAME: it is part of asset URLs
    process.env.NEXT_PUBLIC_CHAIN_SHORT_NAME || 'soneium',
    process.env.NEXT_PUBLIC_RPC_URL || undefined,
    process.env.NEXT_PUBLIC_EXPLORER_URL || undefined,
  );
};

/** The single chain this marketplace runs on, taken from the environment. */
export const activeChain = resolveActiveChain();

export const supportedChains = [activeChain];

/**
 * Gets a chain by its identifier
 * @param identifier - The chain identifier. Can be:
 *   - Chain ID as number (e.g. 1868)
 *   - Chain ID as hex string (e.g. "0x74c")
 *   - EIP-155 formatted string (e.g. "eip155:1868")
 *   - Chain short name (e.g. "soneium")
 * @returns The matching chain object
 * @throws Error if no chain matches the identifier
 * @example
 * // Get by numeric ID
 * const chain = getChain(1868)
 *
 * // Get by hex ID
 * const chain = getChain("0x74c")
 *
 * // Get by EIP-155 format
 * const chain = getChain("eip155:1868")
 *
 * // Get by short name
 * const chain = getChain("soneium")
 */
export const getChain = <T extends number | string>(identifier: T): Chain => {
  const lookupFn = (identifier: T): ((chain: Chain) => boolean) => {
    if (typeof identifier === 'number') {
      return (chain) => chain.id === identifier;
    }

    if (identifier.startsWith('0x')) {
      return (chain) => chain.id === Number.parseInt(identifier, 16);
    }

    if (identifier.startsWith('eip155:')) {
      return (chain) => chain.id.toString() === identifier.split?.(':')?.[1];
    }

    return (chain) =>
      [chain.shortName, chain.id.toString()].includes(identifier);
  };

  const chain = supportedChains.find(lookupFn(identifier));

  if (!chain) throw new Error(`Chain with identifier ${identifier} not found`);

  return chain;
};
