import { ActiveChainConfig } from '@/common/utils/chain.config';
import { env } from '@/configuration/env';
import {
  FEE_PERCENT_MAX_BPS,
  formatFeePercent,
  parseFeePercent,
} from '@/core/order-shape/fee-percent';

// Page limit restriction
export const RESTRICTED_LIMIT = 30;

// Cache
export const CACHE_EXPIRE_SECONDS = 60 * 1;
export const OWNER_UPDATE_ASSETS_QUEUE = 'owner-update-assets-queue';
export const CONTRACT_UPDATE_ASSETS_QUEUE = 'contract-update-assets-queue';

export const BUILD_ID_KEY = 'BUILD_ID';
// Status of an in-process background sync (owner assets / contract assets)
export enum QUEUE_STATUS {
  PENDING = 'PENDING',
  RUNNING = 'RUNNING',
  CONFIRM = 'CONFIRM',
}

export enum ContractType {
  ERC20 = 'ERC20',
  ERC721 = 'ERC721',
  ERC1155 = 'ERC1155',
  UNKNOWN = 'UNKNOWN',
}

// Auth
export const UUID_V4_REGEX = new RegExp(
  /^[a-fA-F0-9]{8}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{12}$/i,
);
export const DEV_ENVIRONMENT_HOST_REGEX = new RegExp(
  /^(localhost|127\.0\.0\.1|0\.0\.0\.0)(:\d{1,5})?|lootex\.dev$/,
);
// @dev %c: chainFamily, %a: address
export const AUTH_CHALLENGE_CACHE_KEY_TEMPLATE = 'LOOTEX_ID_CHALLENGE:%c:%a';
export const AUTH_EMAIL_OTP_KEY_TEMPLATE = 'LOOTEX_ID_EMAIL_OTP:%a';
export const AUTH_JWT_COOKIE_KEY = 'lootex_auth';

export const AUTH_APTOS_SIGNUP_MESSAGE = 'Sign Up Lootex ID';
export const AUTH_APTOS_SIGNUP_TEMPLATE = `APTOS\nmessage: ${AUTH_APTOS_SIGNUP_MESSAGE}\nnonce: %c`;
export const AUTH_COOKIE_EXPIRE_DATE = new Date(
  'Thu, 01 Jan 1970 00:00:00 GMT',
);
export const WEB3_SUPPORTED_CHAIN_FAMILIES = ['ETH', 'SOL', 'APTOS', 'FLOW'];

export const ETH_ADDRESS_REGEX = /^0x[a-fA-F0-9]{40}$/;
// orders are only accepted for the configured chain
export const SUPPORT_CHAIN_ID_REGEX = new RegExp(`^${ActiveChainConfig.id}$`);

// env: how long (seconds) a background sync blocks the next one
export enum QUEUE_ENV {
  QUEUE_OWNER_ASSETS_EXPIRED = 'QUEUE_OWNER_ASSETS_EXPIRED',
  QUEUE_CONTRACT_ASSETS_EXPIRED = 'QUEUE_CONTRACT_ASSETS_EXPIRED',
}

// ipfs
export const IPFS_GATEWAY = 'https://ipfs.io/ipfs/';

export const MAIN_CHAIN_IDS = [ActiveChainConfig.id];
export const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
export const CONTRACT_ADDRESS_UNKNOWN = ZERO_ADDRESS;

// Marketplace (operator) fee. SERVICE_FEE_RATE is in percent ("2" = 2%), at
// most 2 decimals, parsed by the same parser as the order-shape check
// (W5-H2): "2.555", "1e-1", "-0", "abc" or > 100 throw FeePercentError when
// this module loads, i.e. the API refuses to start instead of refusing every
// order. No address, the zero address, a rate of 0 or 100 means no fee.
export const SERVICE_FEE_ADDRESS = env.serviceFeeAddress();
const serviceFeeBps = parseFeePercent(env.serviceFeeRate());
export const SERVICE_FEE_RATE =
  ETH_ADDRESS_REGEX.test(SERVICE_FEE_ADDRESS) &&
  SERVICE_FEE_ADDRESS !== CONTRACT_ADDRESS_UNKNOWN &&
  serviceFeeBps > 0n &&
  serviceFeeBps < FEE_PERCENT_MAX_BPS
    ? Number(formatFeePercent(serviceFeeBps))
    : 0;

export enum CLOUDWATCH_LOGS {
  CLOUDWATCH_LOGS = 'cloudwatch_logs',
  RPC_EVENT_POLLER = 'rpc_event_poller',
  RPC_SERVICE = 'rpc_service',
  MORALIS = 'moralis',
  COVALENT = 'covalent',
  COMMON = 'common', // default
}

export const NODE_ENV = 'NODE_ENV';
export const NODE_ENV_PRODUCTION = 'production';
export const NODE_ENV_DEVELOPMENT = 'development';



