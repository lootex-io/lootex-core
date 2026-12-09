/**
 * Glue between the tests and the product.
 *
 * Everything that creates, signs, fulfils or cancels an order goes through the
 * client's own SDK (`apps/client/src/sdk`) in the order the UI modals call it,
 * and every API call goes through the SDK's API client, so a passing test means
 * the code the browser runs works. Only the chain fixtures (handing NFTs and
 * WETH to test wallets, time travel) talk to anvil directly.
 */
import { execFileSync } from 'node:child_process';
import {
  http,
  type Account,
  type Chain,
  type Transport,
  type WalletClient,
  createPublicClient,
  createTestClient,
  createWalletClient,
  erc20Abi,
  erc721Abi,
  parseAbi,
  parseErc6492Signature,
  parseEther,
} from 'viem';
import { mnemonicToAccount } from 'viem/accounts';

import { createApiClient } from '@/sdk/api/api-client';
import { activeChain } from '@/sdk/chains/constants';
import { createLootexClient } from '@/sdk/client/index';
import { createMarketplace } from '@/sdk/marketplace/marketplace';
import type { FeeConfig } from '@/sdk/marketplace/types';
import { getAssetCreatorFees, getPlatformFees } from '@/sdk/order/helpers';
import type { LootexOrder } from '@/sdk/order/types';
import {
  getFulfillerSummary,
  getOrderShape,
  toListingOrder,
  toOfferOrder,
} from '@/sdk/order/shape-check';
import type { TradeIntent } from '@/sdk/order/trade-intent';
import { SEAPORT_1_6_ABI } from '@/sdk/seaport/abi';
import { SEAPORT_ADDRESS } from '@/sdk/seaport/constants';
import { NATIVE, WETH9 } from '@/sdk/token/constants';
import type { Token } from '@/sdk/token/types';
import { CurrencyAmount } from '@/sdk/utils/currency-amount';
import { installResponseGuard } from './response-guard';

// B1 (review 4): every answer of the API this suite receives — through the
// SDK's API client below or a scenario's own fetch — is checked for
// disclosed internals (helpers/response-guard.ts). The vitest setup file
// installs it too; installing twice is a no-op.
installResponseGuard();

export { SEAPORT_ADDRESS, SEAPORT_1_6_ABI, activeChain };

/** compose project of the e2e stack under test (e2e/run.sh sets it) */
export const E2E_PROJECT = process.env.E2E_PROJECT ?? 'lootex-e2e';

export const chainId = activeChain.id;
export const rpcUrl = process.env.NEXT_PUBLIC_RPC_URL as string;
export const apiBaseUrl = process.env.NEXT_PUBLIC_LOOTEX_API_BASE_URL as string;
export const frontendUrl = process.env.E2E_FRONTEND_URL as string;
/**
 * OPERATOR_TOKEN of the e2e API (docker-compose.e2e.yml): the operator views
 * (dead letters) answer only with it (second review S19). Not a secret: the
 * e2e stack listens on 127.0.0.1 only.
 */
export const E2E_OPERATOR_TOKEN =
  process.env.E2E_OPERATOR_TOKEN ?? 'e2e-operator-token-not-a-secret-0123456789';

/** The whitelisted ERC-721 collection of apps/server/configs/.env.example. */
export const COLLECTION = '0xfc8e7bda94874f6baa591dd70af0fda1fca201ab' as const;
/** The ERC-1155 fixture e2e/run.sh places on the fork (e2e/contracts/E2E1155.sol). */
export const ERC1155 = '0x1155000000000000000000000000000000001155' as const;

export const ETH: Token = NATIVE[chainId];
export const WETH: Token = WETH9[chainId];

// ---------------------------------------------------------------------------
// The product
// ---------------------------------------------------------------------------

export const lootex = createLootexClient({ baseUrl: apiBaseUrl });
export const apiClient = createApiClient({ client: lootex });
export const marketplace = createMarketplace({ client: lootex });

// ---------------------------------------------------------------------------
// Chain access and wallets
// ---------------------------------------------------------------------------

export const publicClient = createPublicClient({
  chain: activeChain,
  transport: http(rpcUrl),
  pollingInterval: 250,
});

export const testClient = createTestClient({
  chain: activeChain,
  mode: 'anvil',
  transport: http(rpcUrl),
});

type Wallet = WalletClient<Transport, Chain, Account>;

const ANVIL_MNEMONIC =
  'test test test test test test test test test test test junk';

/** anvil's default funded accounts, by index. */
const wallet = (addressIndex: number): Wallet =>
  createWalletClient({
    account: mnemonicToAccount(ANVIL_MNEMONIC, { addressIndex }),
    chain: activeChain,
    transport: http(rpcUrl),
  });

export const wallets = {
  seller: wallet(1),
  buyer: wallet(2),
  seller2: wallet(3),
  bidder: wallet(4),
  /** Receives marketplace fees and nothing else. */
  feeRecipient: wallet(5),
  /** Receives creator fees and nothing else. */
  creator: wallet(6),
  stranger: wallet(7),
  /** Holds only the WETH a scenario gives it. */
  bidder2: wallet(8),
};

export const addressOf = (w: Wallet) => w.account.address;

/** What the UI's `useSendTransaction` does: send, wait for the receipt. */
export const sendTransaction = async (
  w: Wallet,
  tx: { to: `0x${string}`; data?: `0x${string}`; value?: bigint },
) => {
  const hash = await w.sendTransaction(tx);
  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success') {
    throw new Error(`Transaction ${hash} reverted`);
  }
  return receipt;
};

// ---------------------------------------------------------------------------
// Chain fixtures (anvil only)
// ---------------------------------------------------------------------------

export const ownerOf = (tokenId: bigint | number) =>
  publicClient.readContract({
    address: COLLECTION,
    abi: erc721Abi,
    functionName: 'ownerOf',
    args: [BigInt(tokenId)],
  });

export const ethBalance = (address: `0x${string}`) =>
  publicClient.getBalance({ address });

export const wethBalance = (address: `0x${string}`) =>
  publicClient.readContract({
    address: WETH.address,
    abi: erc20Abi,
    functionName: 'balanceOf',
    args: [address],
  });

export const erc1155Abi = parseAbi([
  'function mint(address to, uint256 id, uint256 amount)',
  'function balanceOf(address owner, uint256 id) view returns (uint256)',
]);

export const erc1155Balance = (address: `0x${string}`, tokenId: bigint) =>
  publicClient.readContract({
    address: ERC1155,
    abi: erc1155Abi,
    functionName: 'balanceOf',
    args: [address, tokenId],
  });

/** Moves a token of the whitelisted collection from whoever holds it on mainnet to `to`. */
export const giveNft = async (tokenId: number, to: `0x${string}`) => {
  const owner = await ownerOf(tokenId);
  if (owner.toLowerCase() === to.toLowerCase()) return;
  // gas for the holder, who may be a contract or an empty account
  if ((await ethBalance(owner)) < parseEther('1')) {
    await testClient.setBalance({ address: owner, value: parseEther('1') });
  }
  await testClient.impersonateAccount({ address: owner });
  try {
    const hash = await createWalletClient({
      account: owner,
      chain: activeChain,
      transport: http(rpcUrl),
    }).writeContract({
      address: COLLECTION,
      abi: erc721Abi,
      functionName: 'transferFrom',
      args: [owner, to, BigInt(tokenId)],
    });
    await publicClient.waitForTransactionReceipt({ hash });
  } finally {
    await testClient.stopImpersonatingAccount({ address: owner });
  }
};

/** Plain transfer by the holder, outside the marketplace. */
export const transferNft = async (
  from: Wallet,
  to: `0x${string}`,
  tokenId: number,
) => {
  const hash = await from.writeContract({
    address: COLLECTION,
    abi: erc721Abi,
    functionName: 'transferFrom',
    args: [addressOf(from), to, BigInt(tokenId)],
  });
  return publicClient.waitForTransactionReceipt({ hash });
};

export const wrapEth = async (w: Wallet, amount: string) => {
  const hash = await w.writeContract({
    address: WETH.address,
    abi: parseAbi(['function deposit() payable']),
    functionName: 'deposit',
    value: parseEther(amount),
  });
  await publicClient.waitForTransactionReceipt({ hash });
};

export const mintErc1155 = async (
  to: `0x${string}`,
  tokenId: bigint,
  amount: bigint,
) => {
  const hash = await wallets.stranger.writeContract({
    address: ERC1155,
    abi: erc1155Abi,
    functionName: 'mint',
    args: [to, tokenId, amount],
  });
  await publicClient.waitForTransactionReceipt({ hash });
};

/** Jump the chain clock forward (seconds) and mine a block. */
export const increaseTime = async (seconds: number) => {
  await testClient.increaseTime({ seconds });
  await testClient.mine({ blocks: 1 });
};

// ---------------------------------------------------------------------------
// The flows of the UI, calling the SDK the way the modals do
// ---------------------------------------------------------------------------

export const sleep = (ms: number) =>
  new Promise((resolve) => setTimeout(resolve, ms));

/** Polls until `fn` returns something truthy; returns the value and how long it took. */
export const waitFor = async <T>(
  what: string,
  fn: () => Promise<T | undefined | null | false>,
  { timeoutMs = 120_000, intervalMs = 500 } = {},
): Promise<{ value: T; ms: number }> => {
  const start = Date.now();
  let lastError: unknown;
  while (Date.now() - start < timeoutMs) {
    try {
      const value = await fn();
      if (value) return { value, ms: Date.now() - start };
    } catch (error) {
      lastError = error;
    }
    await sleep(intervalMs);
  }
  throw new Error(
    `Timed out after ${timeoutMs}ms waiting for ${what}${lastError ? `: ${lastError}` : ''}`,
  );
};

export const assetId = (tokenId: number | bigint, contract: string = COLLECTION) =>
  `${activeChain.shortName}/${contract}/${tokenId}`;

/** The fee list the sell / make-offer modals build: marketplace fee + collection creator fee. */
export const feesFor = async (
  tokenId: number | bigint,
  contract: string = COLLECTION,
): Promise<FeeConfig[]> => {
  const platformFees = getPlatformFees(
    await apiClient.orders.getPlatformFeeInfo(),
  );
  const asset = await apiClient.assets.getAsset(assetId(tokenId, contract));
  return [...platformFees, ...getAssetCreatorFees(asset)];
};

type CreateParams = {
  tokenId: number | bigint;
  price: string;
  quantity?: number;
  /** seconds from now; default one day */
  durationSeconds?: number;
  contract?: `0x${string}`;
  tokenType?: 'ERC721' | 'ERC1155';
  /** do everything but posting to the order book */
  postToOrderbook?: boolean;
  /** instead of the fees the modals add (marketplace + creator fee) */
  fees?: FeeConfig[];
};

const createOrders = async (
  w: Wallet,
  orderType: 'LISTING' | 'OFFER',
  params: CreateParams[],
  postToOrderbook = true,
) => {
  const execution = await marketplace.createOrders({
    chainId,
    accountAddress: addressOf(w),
    walletClient: w,
    orders: await Promise.all(
      params.map(
        async ({
          tokenId,
          price,
          quantity = 1,
          durationSeconds = 24 * 3600,
          contract = COLLECTION,
          tokenType = 'ERC721',
          fees,
        }) => ({
          tokenAddress: contract,
          tokenId: tokenId.toString(),
          tokenType,
          quantity,
          unitPrice: CurrencyAmount.fromFormattedAmount(
            orderType === 'LISTING' ? ETH : WETH,
            price,
          ),
          duration: new Date(Date.now() + durationSeconds * 1000),
          orderType,
          fees: fees ?? (await feesFor(tokenId, contract)),
        }),
      ),
    ),
  });

  for (const action of execution.actions) {
    if (action.type === 'approve') {
      await sendTransaction(w, await action.buildTransaction());
    }
  }
  const createAction = execution.actions.find(
    (action) => action.type === 'create',
  );
  if (createAction?.type !== 'create') throw new Error('no create action');

  // the options the sell / make-offer modals pass
  return createAction.createOrders({
    createOrdersOnOrderbook: postToOrderbook,
    enableBulkOrder: true,
    encodeSignature: (signature) => parseErc6492Signature(signature).signature,
  });
};

const createOrder = async (
  w: Wallet,
  orderType: 'LISTING' | 'OFFER',
  { postToOrderbook = true, ...params }: CreateParams,
) => {
  const result = await createOrders(w, orderType, [params], postToOrderbook);
  return {
    order: result.lootexOrders[0] as LootexOrder | undefined,
    seaportOrder: result.seaportOrders[0],
  };
};

/** Sell modal with several NFTs selected: one bulk signature, `POST orders/bulk`. */
export const listMany = async (w: Wallet, params: CreateParams[]) => {
  const { lootexOrders } = await createOrders(w, 'LISTING', params);
  if (lootexOrders.length !== params.length) {
    throw new Error('not every listing was stored');
  }
  return lootexOrders;
};

/** Sell modal: list for native currency. */
export const list = async (w: Wallet, params: CreateParams) => {
  const { order } = await createOrder(w, 'LISTING', params);
  if (!order) throw new Error('listing was not stored');
  return order;
};

/** Make-offer modal: offer in the wrapped native token. */
export const makeOffer = async (w: Wallet, params: CreateParams) => {
  const { order } = await createOrder(w, 'OFFER', params);
  if (!order) throw new Error('offer was not stored');
  return order;
};

/** Sign an order exactly like the modals do, but keep it off the order book. */
export const signOnly = (
  w: Wallet,
  orderType: 'LISTING' | 'OFFER',
  params: CreateParams,
) => createOrder(w, orderType, { ...params, postToOrderbook: false });

/** The orders the purchase button / cart load before opening the purchase modal. */
export const loadOrders = async (hashes: `0x${string}`[]) => {
  const { orders } = await apiClient.orders.getOrders({
    hashes,
    limit: 20,
    page: 1,
  });
  return orders;
};

/**
 * What the purchase / accept-offer modals show for each order (B5): the asset
 * the order book links (or the token picked for a collection offer), the
 * units and the amounts. The SDK compares it with what the order moves. A
 * broken order gets a placeholder, so that the SDK throws its own error.
 */
const intentsOf = (orders: LootexOrder[]): TradeIntent[] =>
  orders.map((order) => {
    try {
      const summary = getFulfillerSummary(order);
      const shape = getOrderShape(order);
      const asset = order.assets?.[0];
      return {
        orderHash: order.hash,
        contract: asset?.contractAddress ?? shape.nft.token,
        tokenId:
          shape.kind === 'collection-offer'
            ? `${order.considerationCriteria?.[0]?.identifier ?? ''}`
            : (asset?.assetTokenId ?? shape.nft.identifier),
        units: summary.units,
        currency: summary.currency.address,
        pays: summary.pays,
        receives: summary.receives,
      };
    } catch {
      return {
        orderHash: order.hash,
        contract: '',
        tokenId: '',
        units: 0n,
        currency: '',
        pays: 0n,
        receives: 0n,
      };
    }
  });

/**
 * Purchase modal / accept-offer modal: approvals, then the Seaport fulfilment,
 * then (unless `sync` is false) the `PUT orders/sync` call the UI makes.
 */
export const fulfill = async (
  w: Wallet,
  orders: LootexOrder[],
  { sync = true }: { sync?: boolean } = {},
) => {
  // the typed paths the modals use (S3): listings are bought, offers are
  // accepted; a mixed batch or an order of neither kind throws here
  const accountAddress = addressOf(w);
  const execution =
    orders.length > 0 && orders.every((order) => order.category === 'listing')
      ? await marketplace.buyListings({
          chainId,
          orders: orders.map(toListingOrder),
          accountAddress,
          intents: intentsOf(orders),
        })
      : await marketplace.acceptOffers({
          chainId,
          orders: orders.map(toOfferOrder),
          accountAddress,
          intents: intentsOf(orders),
        });

  let receipt: Awaited<ReturnType<typeof sendTransaction>> | undefined;
  for (const action of execution.actions) {
    const result = await sendTransaction(w, await action.buildTransaction());
    if (action.type === 'exchange') receipt = result;
  }
  if (!receipt) throw new Error('no exchange action');
  if (sync) await execution.syncTxHashes([receipt.transactionHash]);
  return receipt;
};

/** Purchase modal, from the order hashes the buttons carry. */
export const buy = async (
  w: Wallet,
  hashes: `0x${string}`[],
  options?: { sync?: boolean },
) => {
  const orders = await loadOrders(hashes);
  if (orders.length !== hashes.length) {
    throw new Error(
      `Order book returned ${orders.length} of ${hashes.length} orders`,
    );
  }
  const validations = await marketplace.strictValidateOrders({ chainId, orders });
  const invalid = validations.find((validation) => !validation.isValid);
  if (invalid) {
    throw new Error(`Order not valid: ${invalid.invalidReasons.join(', ')}`);
  }
  return fulfill(w, orders, options);
};

/** Accept-offer modal. */
export const acceptOffer = async (
  w: Wallet,
  hash: `0x${string}`,
  { quantity = 1, sync = true }: { quantity?: number; sync?: boolean } = {},
) => {
  const [order] = await loadOrders([hash]);
  if (!order) throw new Error('Order not found');
  const [validation] = await marketplace.strictValidateOrders({
    chainId,
    orders: [order],
  });
  if (!validation.isValid) {
    throw new Error(`Order not valid: ${validation.invalidReasons.join(', ')}`);
  }
  return fulfill(w, [{ ...order, unitsToFill: BigInt(quantity) }], { sync });
};

/** Cancel-listing modal. */
export const cancel = async (
  w: Wallet,
  orders: LootexOrder[],
  { sync = true }: { sync?: boolean } = {},
) => {
  const execution = await marketplace.cancelOrders({ chainId, orders });
  const receipts = [];
  for (const action of execution.actions) {
    receipts.push(await sendTransaction(w, await action.buildTransaction()));
  }
  if (sync) {
    await execution.syncTxHashes(receipts.map((r) => r.transactionHash));
  }
  return receipts;
};

// ---------------------------------------------------------------------------
// Server state
// ---------------------------------------------------------------------------

/** Runs one SQL statement in the stack's Postgres; rows come back as arrays of strings. */
export const sql = (query: string): string[][] => {
  const out = execFileSync(
    'docker',
    [
      'compose',
      '-p',
      E2E_PROJECT,
      'exec',
      '-T',
      'postgres',
      'psql',
      '-U',
      'lootex',
      '-d',
      'dex-mainnet',
      '-At',
      '-F',
      '\t',
      '-c',
      query,
    ],
    { encoding: 'utf8' },
  );
  return out
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => line.split('\t'));
};

export type OrderRow = {
  isFillable: boolean;
  isCancelled: boolean;
  isExpired: boolean;
};

/** The order's row in the order book, or undefined if it was never stored. */
export const orderRow = (hash: string): OrderRow | undefined => {
  if (!/^0x[0-9a-fA-F]{64}$/.test(hash)) throw new Error(`bad hash ${hash}`);
  const [row] = sql(
    `select is_fillable, is_cancelled, is_expired from seaport_order where hash = '${hash}'`,
  );
  if (!row) return undefined;
  return {
    isFillable: row[0] === 't',
    isCancelled: row[1] === 't',
    isExpired: row[2] === 't',
  };
};

/** Status of the sale/cancel in the order history the activity tabs read. */
export const historyRows = (hash: string) => {
  if (!/^0x[0-9a-fA-F]{64}$/.test(hash)) throw new Error(`bad hash ${hash}`);
  return sql(
    `select category, order_status, coalesce(convert_from(tx_hash, 'utf8'), '') from seaport_order_history where hash = '${hash}' order by created_at`,
  ).map(([category, status, txHash]) => ({ category, status, txHash }));
};

/** Is the order still offered by the API the way the asset page asks for it? */
export const isOfferedByApi = async (
  order: Pick<LootexOrder, 'hash'>,
): Promise<boolean> => {
  const { orders } = await apiClient.orders.getOrders({
    hash: order.hash,
    isFillable: true,
    isCancelled: false,
    isExpired: false,
    limit: 1,
    page: 1,
  });
  return orders.length > 0;
};

/** Owners of a token according to the API (asset page "owned by"). */
export const apiOwners = async (
  tokenId: number | bigint,
  contract: string = COLLECTION,
) => {
  const { accounts } = await apiClient.accounts.getAccountsByAsset({
    chainId,
    contractAddress: contract,
    tokenId: tokenId.toString(),
    limit: 20,
    page: 1,
  });
  return accounts;
};

/** Runs `fn` and returns the HTTP status the API answered with (200 when it did not throw). */
export const statusOf = async (fn: () => Promise<unknown>) => {
  try {
    await fn();
    return 200;
  } catch (error) {
    return Number((error as { status?: number }).status ?? -1);
  }
};

// ---------------------------------------------------------------------------
// Stack control
// ---------------------------------------------------------------------------

/**
 * Recreates the API container with a marketplace fee (docker-compose.e2e.yml
 * reads E2E_SERVICE_FEE_*) and waits until it serves that fee.
 * Pass no fee to go back to the default of no marketplace fee.
 */
export const restartApiWithFee = async (fee?: {
  address: `0x${string}`;
  rate: string;
}) => {
  execFileSync(
    'docker',
    [
      'compose',
      '-p',
      E2E_PROJECT,
      '-f',
      'docker-compose.yml',
      '-f',
      'docker-compose.e2e.yml',
      'up',
      '-d',
      '--no-deps',
      'backend-api',
    ],
    {
      cwd: process.env.E2E_REPO_ROOT,
      stdio: 'pipe',
      env: {
        ...process.env,
        E2E_SERVICE_FEE_ADDRESS: fee?.address ?? '',
        E2E_SERVICE_FEE_RATE: fee?.rate ?? '0',
      },
    },
  );
  await waitFor(
    'the API to come back with the configured fee',
    async () => {
      const response = await fetch(`${apiBaseUrl}/v3/orders/platform-fee`);
      if (!response.ok) return false;
      const info = (await response.json()) as { platformFee: string };
      return Number(info.platformFee) === Number(fee?.rate ?? 0);
    },
    { intervalMs: 1000 },
  );
};

/**
 * Wallet sign-in the way `apps/client/src/lib/auth.ts` does it (sign the
 * EIP-4361 challenge, send it back unchanged with the signature); returns an
 * API client that carries the session cookie.
 */
export const signInApiClient = async (
  address: `0x${string}`,
  sign: (message: string) => Promise<`0x${string}`>,
) => {
  const { challenge } = await apiClient.auth.getChallenge({ address });
  const signature = await sign(challenge);
  let cookie = '';
  await apiClient.request({
    method: 'POST',
    path: '/v3/auth/web3/sign-in',
    body: { address, message: challenge, signature, chainFamily: 'ETH' },
    overrideResponseHandler: async <T>(response: Response) => {
      if (!response.ok) {
        throw new Error(`sign-in failed: ${response.status} ${await response.text()}`);
      }
      cookie = response.headers
        .getSetCookie()
        .map((value) => value.split(';')[0])
        .join('; ');
      return undefined as T;
    },
  });
  if (!cookie) throw new Error('sign-in set no cookie');
  // a browser on the frontend sends its Origin with every write; the API
  // refuses cookie-carrying writes without one (second review S5)
  return createApiClient({
    client: lootex,
    customHeaders: { cookie, origin: new URL(frontendUrl).origin },
  });
};

// ---------------------------------------------------------------------------
// Fault injection (e2e/helpers/rpc-proxy.mjs) and hostile fixtures
// ---------------------------------------------------------------------------

const proxyUrl = process.env.E2E_RPC_PROXY_URL as string;

export type RpcRule = {
  /** which server process: the API, the Seaport poller or the NFT poller */
  client?: 'api' | 'poller' | 'nft';
  method?: string;
  to?: string;
  /** hex fragment of the call data, e.g. a function selector */
  dataIncludes?: string;
  action: 'fail' | 'hold' | 'answer' | 'lag';
  /** 'lag': how many blocks the second backend is behind (default 1) */
  blocks?: number;
  /** only the first N matching requests; default: all of them */
  times?: number;
  /** 'fail': the JSON-RPC error to answer; default a node failure (-32000) */
  error?: { code: number; message: string; data?: string };
  /** 'answer': the result each matching call gets (per call, also in a batch) */
  result?: unknown;
  /** a call whose JSON params contain this text does not match */
  paramsExclude?: string;
};

/**
 * A `rpcFault` error that is the contract's answer (a revert), not the
 * node's: the pollers count it toward EVENT_POLLER_MAX_ATTEMPTS and park the
 * event; a node failure is retried until it recovers (R13).
 */
export const REVERT_ERROR = {
  code: 3,
  message: 'execution reverted',
  data: '0xdeadbeef',
};

const proxy = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
  const call = () =>
    fetch(`${proxyUrl}/__control/${path}`, {
      method,
      headers: { 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
  let response: Response;
  try {
    response = await call();
  } catch (e) {
    // a kept-alive control socket the proxy closed while idle (e.g. during a
    // slow `compose kill`) fails with "other side closed" before the request
    // is read; GET / DELETE are idempotent, so they are sent once more
    const code = (e as { cause?: { code?: string } }).cause?.code;
    if (method === 'POST' || code !== 'UND_ERR_SOCKET') throw e;
    response = await call();
  }
  return (await response.json()) as T;
};

export const rpcFault = {
  add: async (rule: RpcRule) =>
    (await proxy<{ id: string }>('POST', 'rules', rule)).id,
  state: (id: string) =>
    proxy<{ hits: number; holding: number }>('GET', `rules/${id}`),
  /** Removes the rule; answers it was holding back are delivered now. */
  remove: (id: string) => proxy<{ hits: number }>('DELETE', `rules/${id}`),
  clear: () => proxy<{ hits: number }>('DELETE', 'rules'),
};

/** `Seaport.getOrderStatus(bytes32)` */
export const GET_ORDER_STATUS_SELECTOR = '0x46423aa7';

/**
 * A contract that emits whatever log it is told to: call data is
 * topic0 | topic1 | topic2 | data, emitted as LOG3. Stands for "any contract
 * an attacker deploys" in the forged-event scenarios.
 *   CALLDATASIZE PUSH1 60 SWAP1 SUB DUP1 PUSH1 60 PUSH1 00 CALLDATACOPY
 *   PUSH1 40 CALLDATALOAD PUSH1 20 CALLDATALOAD PUSH1 00 CALLDATALOAD
 *   DUP4 PUSH1 00 LOG3 STOP
 */
export const LOG_EMITTER = '0x00000000000000000000000000000000000e2e01' as const;
const LOG_EMITTER_CODE =
  '0x3660609003806060600037604035602035600035836000a300' as const;

/**
 * A contract that answers every call with (false, true, 0, 0): as
 * `getOrderStatus` that reads "cancelled".
 *   PUSH1 01 PUSH1 20 MSTORE PUSH1 80 PUSH1 00 RETURN
 */
export const FAKE_SEAPORT = '0x00000000000000000000000000000000000e2e02' as const;
const FAKE_SEAPORT_CODE = '0x600160205260806000f3' as const;

export const installHostileContracts = async () => {
  await testClient.setCode({ address: LOG_EMITTER, bytecode: LOG_EMITTER_CODE });
  await testClient.setCode({
    address: FAKE_SEAPORT,
    bytecode: FAKE_SEAPORT_CODE,
  });
};

/** Emits a log with three topics from LOG_EMITTER; returns the receipt. */
export const emitLog = (
  w: Wallet,
  topics: [`0x${string}`, `0x${string}`, `0x${string}`],
  data: `0x${string}`,
) =>
  sendTransaction(w, {
    to: LOG_EMITTER,
    data: `0x${topics.map((t) => t.slice(2)).join('')}${data.slice(2)}`,
  });

export const transferErc1155 = async (
  from: Wallet,
  to: `0x${string}`,
  tokenId: bigint,
  amount: bigint,
) => {
  const hash = await from.writeContract({
    address: ERC1155,
    abi: parseAbi([
      'function safeTransferFrom(address from, address to, uint256 id, uint256 amount, bytes data)',
    ]),
    functionName: 'safeTransferFrom',
    args: [addressOf(from), to, tokenId, amount, '0x'],
  });
  return publicClient.waitForTransactionReceipt({ hash });
};

/** Mints an ERC-1155 token id nobody used before and waits until the API knows it. */
export const freshErc1155 = async (to: `0x${string}`, amount: bigint) => {
  const tokenId = BigInt(1 + Math.floor(Math.random() * 2 ** 31));
  await mintErc1155(to, tokenId, amount);
  await waitFor('the API to know the minted token', () =>
    apiClient.assets.getAsset(assetId(tokenId, ERC1155)).catch(() => null),
  );
  return tokenId;
};

/** Units of the order's NFT item that the order book still shows as available. */
export const availableUnits = (hash: string) => {
  if (!/^0x[0-9a-fA-F]{64}$/.test(hash)) throw new Error(`bad hash ${hash}`);
  const [row] = sql(
    `select convert_from(a.available_amount, 'utf8') from seaport_order_asset a join seaport_order o on o.id = a.seaport_order_id where o.hash = '${hash}' and a.item_type in (2, 3)`,
  );
  return row?.[0];
};

/** The order's lifecycle state (`seaport_order.status`). */
export const orderStatus = (hash: string) => {
  if (!/^0x[0-9a-fA-F]{64}$/.test(hash)) throw new Error(`bad hash ${hash}`);
  return sql(`select status from seaport_order where hash = '${hash}'`)[0]?.[0];
};

/** Hash of the listing `asset_extra` holds as the asset's best one. */
export const storedBestListing = (
  tokenId: number | bigint,
  contract: string = COLLECTION,
) =>
  sql(
    `select convert_from(o.hash, 'utf8') from asset a join contract c on c.id = a.contract_id join asset_extra e on e.asset_id = a.id join seaport_order o on o.id = e.best_listing_order_id where a.token_id = '${BigInt(tokenId)}' and convert_from(c.address, 'utf8') = '${contract.toLowerCase()}'`,
  )[0]?.[0];

/** Last block the Seaport event poller has marked as done. */
export const seaportPollerBlock = () =>
  Number(
    sql(`select last_polled_block from poller_progress where chain_id = ${chainId}`)[0]?.[0],
  );

/** docker compose, in the e2e project. */
export const compose = (...args: string[]) =>
  execFileSync(
    'docker',
    [
      'compose',
      '-p',
      E2E_PROJECT,
      '-f',
      'docker-compose.yml',
      '-f',
      'docker-compose.e2e.yml',
      ...args,
    ],
    { cwd: process.env.E2E_REPO_ROOT, stdio: 'pipe', encoding: 'utf8' },
  );

/** The asset detail request the asset page makes (it also re-checks the asset's orders). */
export const viewAsset = (tokenId: number | bigint, contract: string = COLLECTION) =>
  apiClient.assets.getAsset(assetId(tokenId, contract));

/** `GET orders/sync`, the call the purchase modal makes when its own check fails. */
export const syncOrder = (
  order: Pick<LootexOrder, 'hash'>,
  exchangeAddress: string = SEAPORT_ADDRESS,
) =>
  apiClient.misc.syncOrder({
    hash: order.hash,
    chainId,
    exchangeAddress: exchangeAddress.toLowerCase() as `0x${string}`,
  });

export const syncTx = (txHash: `0x${string}`) =>
  apiClient.misc.syncTxHash({ chainId, txHash });

/** The API client of a wallet after the wallet sign-in of the UI. */
export const signedIn = (w: Wallet) =>
  signInApiClient(addressOf(w), (message) => w.signMessage({ message }));

export const transferWeth = async (
  from: Wallet,
  to: `0x${string}`,
  amount: bigint,
) => {
  const hash = await from.writeContract({
    address: WETH.address,
    abi: erc20Abi,
    functionName: 'transfer',
    args: [to, amount],
  });
  return publicClient.waitForTransactionReceipt({ hash });
};

/** Offers the asset page shows for a token (apps/client/src/features/asset/use-get-offers.ts). */
export const offersShown = async (tokenId: number | bigint) => {
  const { orders } = await apiClient.orders.getOrders({
    chainId,
    contractAddress: COLLECTION,
    tokenId: tokenId.toString(),
    category: 'OFFER',
    isFillable: true,
    isExpired: false,
    isCancelled: false,
    sortBy: [
      ['perPrice', 'DESC'],
      ['endTime', 'ASC'],
    ],
    limit: 10,
    page: 1,
  });
  return orders;
};

// ---------------------------------------------------------------------------
// Poller dead letters and the burnable ERC-721 fixture (scenario 15)
// ---------------------------------------------------------------------------

/** Burnable ERC-721 fixture placed on the fork by e2e/run.sh (contracts/E2E721.sol). */
export const ERC721_BURNABLE = '0x0721000000000000000000000000000000000721' as const;

export const erc721BurnableAbi = parseAbi([
  'function mint(address to, uint256 tokenId)',
  'function burn(uint256 tokenId)',
  'function ownerOf(uint256 tokenId) view returns (address)',
]);

/** Mints a token id of the burnable fixture that was never used on this fork. */
export const freshErc721 = async (to: `0x${string}`) => {
  const tokenId = BigInt(1 + Math.floor(Math.random() * 2 ** 31));
  const hash = await wallets.stranger.writeContract({
    address: ERC721_BURNABLE,
    abi: erc721BurnableAbi,
    functionName: 'mint',
    args: [to, tokenId],
  });
  await publicClient.waitForTransactionReceipt({ hash });
  return tokenId;
};

export const burnErc721 = async (w: Wallet, tokenId: bigint) => {
  const hash = await w.writeContract({
    address: ERC721_BURNABLE,
    abi: erc721BurnableAbi,
    functionName: 'burn',
    args: [tokenId],
  });
  return publicClient.waitForTransactionReceipt({ hash });
};

/**
 * Recreates both poller containers with another retry budget
 * (EVENT_POLLER_MAX_ATTEMPTS / EVENT_POLLER_RETRY_MAX_BACKOFF_MS through
 * docker-compose.e2e.yml). No argument: back to the defaults.
 */
export const restartPollers = (retry?: { maxAttempts: number; maxBackoffMs: number }) =>
  execFileSync(
    'docker',
    [
      'compose',
      '-p',
      E2E_PROJECT,
      '-f',
      'docker-compose.yml',
      '-f',
      'docker-compose.e2e.yml',
      'up',
      '-d',
      '--no-deps',
      'event-poller',
      'event-poller-nft-transfer',
    ],
    {
      cwd: process.env.E2E_REPO_ROOT,
      stdio: 'pipe',
      env: {
        ...process.env,
        E2E_POLLER_MAX_ATTEMPTS: String(retry?.maxAttempts ?? 20),
        E2E_POLLER_MAX_BACKOFF_MS: String(retry?.maxBackoffMs ?? 60000),
      },
    },
  );

export type DeadLetter = { id: string; poller: string; status: string; attempts: number; eventKey: string };

/** Rows of poller_dead_letter whose event key contains `fragment` (a tx hash, a token id). */
export const deadLetters = (fragment: string): DeadLetter[] => {
  if (!/^[0-9a-zA-Z:]+$/.test(fragment)) throw new Error(`bad fragment ${fragment}`);
  return sql(
    `select id, poller, status, attempts, event_key from poller_dead_letter where event_key like '%${fragment.toLowerCase()}%' order by id`,
  ).map(([id, poller, status, attempts, eventKey]) => ({
    id,
    poller,
    status,
    attempts: Number(attempts),
    eventKey,
  }));
};

/** What README.md, "Operator notes", tells an operator to run. */
export const requeueDeadLetter = (id: string) => {
  if (!/^[0-9]+$/.test(id)) throw new Error(`bad id ${id}`);
  sql(
    `update poller_dead_letter set status = 'retrying', attempts = 0, next_attempt_at = now() where id = ${id}`,
  );
};
