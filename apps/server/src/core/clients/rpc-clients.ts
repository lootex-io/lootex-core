/**
 * Review 8, class A rule A1: the ONE place an RPC client (ethers v5 / v6
 * provider, viem public client) is constructed (core/clients/clients.a1.spec.ts
 * fails on `new ethers.providers.*Provider`, `new ethersV6.JsonRpcProvider`,
 * `createPublicClient(` or a viem `http(` transport anywhere else).
 *
 * Per JSON-RPC request:
 *   ethers v5   timeout RPC_REQUEST_TIMEOUT_MS (as found: ethers' 120 s);
 *               a 429 is retried at most RPC_THROTTLE_ATTEMPTS times (as
 *               found: 12 with exponential backoff)
 *   ethers v6   timeout RPC_REQUEST_TIMEOUT_MS (as found: 300 s), at most
 *               RPC_THROTTLE_ATTEMPTS 429 attempts, a static network (as
 *               found: network detection retried every second for ever
 *               while the endpoint was down)
 *   viem        timeout RPC_REQUEST_TIMEOUT_MS, RPC_VIEM_RETRY_COUNT retries
 *               (as found: 10 s and 3 retries with backoff)
 * Retrying on another endpoint is the caller's business
 * (`@RpcCall`, rpc-handler.service.ts: up to 6 tries of at most 10 s).
 */
import { ethers } from 'ethers';
import { ethers as ethersV6 } from 'ethers-v6';
import {
  createPublicClient,
  defineChain,
  http,
  type Chain,
  type HttpTransport,
  type PublicClient,
} from 'viem';

export type ViemPublicClient = PublicClient<HttpTransport, Chain>;

export const RPC_REQUEST_TIMEOUT_MS = 10_000;
export const RPC_THROTTLE_ATTEMPTS = 2;
export const RPC_VIEM_RETRY_COUNT = 1;

/** ethers v5 StaticJsonRpcProvider (no network detection per call). */
export const createEthersProvider = (
  url: string,
  chainId: number,
  timeoutMs: number = RPC_REQUEST_TIMEOUT_MS,
): ethers.providers.StaticJsonRpcProvider =>
  new ethers.providers.StaticJsonRpcProvider(
    { url, timeout: timeoutMs, throttleLimit: RPC_THROTTLE_ATTEMPTS },
    +chainId,
  );

/** ethers v6 JsonRpcProvider with a static network. */
export const createEthersV6Provider = (
  url: string,
  chainId: number,
  timeoutMs: number = RPC_REQUEST_TIMEOUT_MS,
): ethersV6.JsonRpcProvider => {
  const request = new ethersV6.FetchRequest(url);
  request.timeout = timeoutMs;
  request.setThrottleParams({ maxAttempts: RPC_THROTTLE_ATTEMPTS });
  return new ethersV6.JsonRpcProvider(request, +chainId, {
    staticNetwork: ethersV6.Network.from(+chainId),
  });
};

/** viem public client on one endpoint of chain `chainId`. */
export const createViemClient = (url: string, chainId: number): ViemPublicClient => {
  const chain = defineChain({
    id: +chainId,
    name: 'CustomChain',
    nativeCurrency: { name: 'Custom', symbol: 'Custom', decimals: 18 },
    rpcUrls: { default: { http: [url] } },
  });
  const transport = http(url, { timeout: RPC_REQUEST_TIMEOUT_MS, retryCount: RPC_VIEM_RETRY_COUNT });
  // (typed through the parameters: viem's inferred client type is too deep for tsc's declaration emit)
  const create = createPublicClient as (p: { chain: Chain; transport: HttpTransport }) => ViemPublicClient;
  return create({ chain, transport });
};
