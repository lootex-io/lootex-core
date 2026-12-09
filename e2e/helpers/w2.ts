import { buildFulfillTransaction } from '@/sdk/marketplace/fulfill-orders';
import type { LootexOrder } from '@/sdk/order/types';
/**
 * Helpers of the review-3 scenarios 22 (bounded tx sync) and 24 (ERC-1155
 * offer accepted with the payment sent elsewhere). Everything that trades goes
 * through the client's SDK, like harness.ts; only the fixtures talk to anvil.
 */
import { encodeFunctionData, parseAbi } from 'viem';
import {
  ERC1155,
  SEAPORT_ADDRESS,
  addressOf,
  erc1155Abi,
  publicClient,
  sendTransaction,
  type wallets,
} from './harness';

type Wallet = (typeof wallets)['seller'];

const proxyUrl = process.env.E2E_RPC_PROXY_URL as string;

export type RpcCounts = Record<
  string,
  { total: number; methods: Record<string, number> }
>;

/**
 * JSON-RPC calls the server processes made through the e2e rpc-proxy, per
 * caller (`api`, `poller`, `nft`) and method (e2e/helpers/rpc-proxy.mjs).
 */
export const rpcCounts = {
  get: async (): Promise<RpcCounts> => {
    const response = await fetch(`${proxyUrl}/__control/counts`);
    if (!response.ok) {
      throw new Error(
        `the rpc-proxy has no call counter (HTTP ${response.status}): it runs an older e2e/helpers/rpc-proxy.mjs; recreate it (e2e/run.sh up)`,
      );
    }
    return (await response.json()) as RpcCounts;
  },
  reset: async (): Promise<RpcCounts> => {
    const response = await fetch(`${proxyUrl}/__control/counts`, {
      method: 'DELETE',
    });
    if (!response.ok) {
      throw new Error(
        `the rpc-proxy has no call counter (HTTP ${response.status}): it runs an older e2e/helpers/rpc-proxy.mjs; recreate it (e2e/run.sh up)`,
      );
    }
    return (await response.json()) as RpcCounts;
  },
};

/** Multicall3, deployed at the same address on every chain the fork comes from */
export const MULTICALL3 = '0xcA11bde05977b3631167028862bE2a173976CA11' as const;
const multicall3Abi = parseAbi([
  'struct Call3 { address target; bool allowFailure; bytes callData; }',
  'struct Result { bool success; bytes returnData; }',
  'function aggregate3(Call3[] calls) payable returns (Result[] returnData)',
]);

/**
 * An "airdrop": one transaction that mints one fresh ERC-1155 token id to
 * each of `count` new addresses (one TransferSingle log each), through
 * Multicall3. Returns the receipt and the token ids.
 */
export const airdropErc1155 = async (w: Wallet, count: number) => {
  const code = await publicClient.getCode({ address: MULTICALL3 });
  if (!code || code === '0x') throw new Error('no Multicall3 on the fork');
  const base = BigInt(1 + Math.floor(Math.random() * 2 ** 40)) * 1000n;
  const tokenIds = Array.from({ length: count }, (_, i) => base + BigInt(i));
  const calls = tokenIds.map((tokenId, i) => ({
    target: ERC1155,
    allowFailure: false,
    callData: encodeFunctionData({
      abi: erc1155Abi,
      functionName: 'mint',
      // a fresh, empty address per token
      args: [
        `0x${(base + BigInt(i) + 1n).toString(16).padStart(40, 'e')}` as `0x${string}`,
        tokenId,
        1n,
      ],
    }),
  }));
  const receipt = await sendTransaction(w, {
    to: MULTICALL3,
    data: encodeFunctionData({
      abi: multicall3Abi,
      functionName: 'aggregate3',
      args: [calls],
    }),
  });
  return { receipt, tokenIds };
};

/**
 * The accept-offer transaction the SDK builds, sent by `seller`, but with the
 * offer's payment going to `paymentRecipient` (Seaport's `recipient`): what a
 * router or another wallet front end may do. The fulfiller's NFT approval is
 * given to Seaport itself (the SDK's fulfilments use no conduit).
 */
export const acceptOfferPayingElsewhere = async (
  seller: Wallet,
  order: LootexOrder,
  paymentRecipient: `0x${string}`,
  units = 1n,
) => {
  await sendTransaction(seller, {
    to: ERC1155,
    data: encodeFunctionData({
      abi: parseAbi([
        'function setApprovalForAll(address operator, bool approved)',
      ]),
      functionName: 'setApprovalForAll',
      args: [SEAPORT_ADDRESS, true],
    }),
  });
  // the SDK's own encoding: `accountAddress` is the recipient argument
  const tx = buildFulfillTransaction({
    orders: [{ ...order, unitsToFill: units }],
    accountAddress: paymentRecipient,
    seaportAddress: SEAPORT_ADDRESS,
  });
  return sendTransaction(seller, tx);
};

export { addressOf };
