// Importing the configuration module first makes ConfigModule.forRoot() load
// configs/.env into process.env before the values below are read. Without it,
// running outside Docker (`pnpm dev`) would evaluate this file before the env
// file is loaded and silently fall back to the defaults.
import '@/configuration/configuration.module';

// Core configuration for the Single Chain setup.
// This allows the user to configure the target chain via .env without modifying code.

const list = (value?: string) =>
    (value || '').split(',').map(s => s.trim()).filter(s => s);

export const ActiveChainConfig = {
    id: Number(process.env.CHAIN_ID) || 1868, // Default to Soneium if missing
    name: process.env.CHAIN_NAME || 'soneium', // Enum key correspondence
    shortName: process.env.CHAIN_SHORT_NAME || 'soneium',

    // RPC Configurations
    rpc: {
        main: list(process.env.CHAIN_RPC_URL_MAIN),
        backup: list(process.env.CHAIN_RPC_URL_BACKUP),
        eventPoller: list(process.env.CHAIN_RPC_URL_EVENT_POLLER),
    },

    // Ethereum mainnet RPCs, used only to read the Chainlink USD price feeds
    priceFeedRpc: list(
        process.env.PRICE_FEED_RPC_URL ||
        'https://ethereum-rpc.publicnode.com,https://eth.llamarpc.com,https://eth.drpc.org',
    ),

    // Chain properties
    blockTimeMs: Number(process.env.CHAIN_BLOCK_TIME_MS) || 2000,
    currency: {
        symbol: process.env.CHAIN_CURRENCY_SYMBOL || 'ETH',
        decimals: Number(process.env.CHAIN_CURRENCY_DECIMALS) || 18,
    },

    // Contracts
    contracts: {
        seaport: list(process.env.CHAIN_SEAPORT_ADDRESS),
        // EIP-712 domain version of that contract ("1.6" for Seaport 1.6)
        seaportVersion: process.env.CHAIN_SEAPORT_VERSION || '1.6',
    },

    // URLs
    explorerUrl: process.env.CHAIN_EXPLORER_URL || '',
};
