import { http, createConfig } from 'wagmi';
import { activeChain } from '@/sdk/exports/chains';

// Chain and RPC come from NEXT_PUBLIC_CHAIN_ID / NEXT_PUBLIC_RPC_URL
export const config = createConfig({
  chains: [activeChain],
  transports: {
    [activeChain.id]: http(),
  },
});

export const defaultChain = activeChain;
