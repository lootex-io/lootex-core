/**
 * An injected EIP-1193 wallet for the browser flows. The page gets a
 * `window.ethereum` whose `request` is bridged to Node (`page.exposeFunction`);
 * Node answers account/chain questions itself, signs with an anvil test key
 * (or, for a contract wallet, returns a dummy signature its ERC-1271 accepts)
 * and forwards everything else to the anvil fork.
 */
import type { BrowserContext, Page } from '@playwright/test';
import {
  http,
  type Hex,
  type TypedDataDefinition,
  createWalletClient,
  defineChain,
  hexToBigInt,
  numberToHex,
} from 'viem';
import { mnemonicToAccount } from 'viem/accounts';

const ANVIL_MNEMONIC = 'test test test test test test test test test test test junk';

const rpcUrl = () => process.env.NEXT_PUBLIC_RPC_URL as string;
const chainId = () => Number(process.env.NEXT_PUBLIC_CHAIN_ID);

export type WalletSpec =
  /** anvil default mnemonic account, by index (same indices as `wallets` in harness.ts) */
  | { kind: 'mnemonic'; addressIndex: number }
  /** an address that is a contract wallet on the fork (ERC-1271 accepts anything);
   *  transactions are sent through anvil_impersonateAccount */
  | { kind: 'contract'; address: `0x${string}` };

type RpcError = { code: number; message: string; data?: unknown };
type Answer = { result?: unknown; error?: RpcError };

const rpc = async (method: string, params: unknown[] = []): Promise<Answer> => {
  const response = await fetch(rpcUrl(), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const body = (await response.json()) as { result?: unknown; error?: RpcError };
  return body.error ? { error: body.error } : { result: body.result };
};

const DUMMY_SIGNATURE = `0x${'11'.repeat(65)}` as const;

/** One log line per wallet request, for debugging a failed flow. */
export type WalletLog = { method: string; ok: boolean; note?: string }[];

export const walletHandler = (spec: WalletSpec, log: WalletLog = []) => {
  const chain = defineChain({
    id: chainId(),
    name: 'e2e fork',
    nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
    rpcUrls: { default: { http: [rpcUrl()] } },
  });
  const account =
    spec.kind === 'mnemonic'
      ? mnemonicToAccount(ANVIL_MNEMONIC, { addressIndex: spec.addressIndex })
      : undefined;
  const address = (account?.address ?? (spec.kind === 'contract' ? spec.address : undefined))!;
  const walletClient = account
    ? createWalletClient({ account, chain, transport: http(rpcUrl()) })
    : undefined;

  const handle = async (method: string, params: unknown[]): Promise<Answer> => {
    switch (method) {
      case 'eth_requestAccounts':
      case 'eth_accounts':
        return { result: [address] };
      case 'eth_chainId':
        return { result: numberToHex(chainId()) };
      case 'net_version':
        return { result: String(chainId()) };
      case 'wallet_switchEthereumChain':
      case 'wallet_addEthereumChain':
        return { result: null };
      case 'wallet_requestPermissions':
      case 'wallet_getPermissions':
        return { result: [{ parentCapability: 'eth_accounts' }] };
      case 'wallet_revokePermissions':
        return { result: null };
      case 'personal_sign': {
        const [message] = params as [Hex];
        if (!account) return { result: DUMMY_SIGNATURE };
        return { result: await account.signMessage({ message: { raw: message } }) };
      }
      case 'eth_signTypedData_v4': {
        const [, json] = params as [string, string];
        if (!account) return { result: DUMMY_SIGNATURE };
        const { domain, types, primaryType, message } = JSON.parse(json);
        const { EIP712Domain: _, ...rest } = types;
        return {
          result: await account.signTypedData({
            domain,
            types: rest,
            primaryType,
            message,
          } as TypedDataDefinition),
        };
      }
      case 'eth_sendTransaction': {
        const [tx] = params as [
          { to?: Hex; data?: Hex; value?: Hex; gas?: Hex },
        ];
        if (walletClient && account) {
          const hash = await walletClient.sendTransaction({
            account,
            chain,
            to: tx.to,
            data: tx.data,
            value: tx.value ? hexToBigInt(tx.value) : undefined,
            gas: tx.gas ? hexToBigInt(tx.gas) : undefined,
          });
          return { result: hash };
        }
        await rpc('anvil_impersonateAccount', [address]);
        try {
          return await rpc('eth_sendTransaction', [{ ...tx, from: address }]);
        } finally {
          await rpc('anvil_stopImpersonatingAccount', [address]);
        }
      }
      default:
        return rpc(method, params);
    }
  };

  return {
    address,
    log,
    async request(method: string, params: unknown[] = []): Promise<Answer> {
      try {
        const answer = await handle(method, params ?? []);
        log.push({ method, ok: !answer.error, note: answer.error?.message });
        return answer;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        log.push({ method, ok: false, note: message });
        return { error: { code: -32603, message } };
      }
    },
  };
};

/** Runs in the page before any of its scripts. */
const injectProvider = ({ address, chainIdHex }: { address: string; chainIdHex: string }) => {
  type Listener = (...args: unknown[]) => void;
  const listeners = new Map<string, Set<Listener>>();
  const bridge = (window as unknown as {
    __e2eWallet: (method: string, params: unknown[]) => Promise<{
      result?: unknown;
      error?: { code: number; message: string; data?: unknown };
    }>;
  }).__e2eWallet;

  const provider = {
    isE2EWallet: true,
    async request({ method, params }: { method: string; params?: unknown[] }) {
      const answer = await bridge(method, (params ?? []) as unknown[]);
      if (answer.error) {
        const error = new Error(answer.error.message) as Error & {
          code: number;
          data?: unknown;
        };
        error.code = answer.error.code;
        error.data = answer.error.data;
        throw error;
      }
      if (method === 'eth_requestAccounts') {
        queueMicrotask(() => {
          for (const fn of listeners.get('connect') ?? []) fn({ chainId: chainIdHex });
        });
      }
      return answer.result;
    },
    on(event: string, fn: Listener) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)!.add(fn);
      return provider;
    },
    removeListener(event: string, fn: Listener) {
      listeners.get(event)?.delete(fn);
      return provider;
    },
  };
  (window as unknown as { ethereum: typeof provider }).ethereum = provider;

  // EIP-6963, for libraries that discover wallets that way
  const info = {
    uuid: '00000000-0000-4000-8000-00000000e2e0',
    name: 'E2E Wallet',
    icon: 'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>',
    rdns: 'dev.e2e.wallet',
  };
  const announce = () =>
    window.dispatchEvent(
      new CustomEvent('eip6963:announceProvider', {
        detail: Object.freeze({ info, provider }),
      }),
    );
  window.addEventListener('eip6963:requestProvider', announce);
  announce();
  void address;
};

/**
 * Gives every page of `context` the wallet `spec`. Call before opening pages.
 */
export const installWallet = async (context: BrowserContext, spec: WalletSpec) => {
  const wallet = walletHandler(spec);
  await context.exposeFunction('__e2eWallet', (method: string, params: unknown[]) =>
    wallet.request(method, params),
  );
  await context.addInitScript(injectProvider, {
    address: wallet.address,
    chainIdHex: numberToHex(chainId()),
  });
  return wallet;
};

/** Clicks "Connect Wallet" in the header and picks the injected wallet. */
export const connectWallet = async (page: Page, address: string) => {
  const short = new RegExp(`^${address.slice(0, 6)}\\.\\.\\.${address.slice(-4)}$`, 'i');
  const header = page.getByRole('button', { name: /^Connect Wallet$|^0x[0-9a-fA-F]{4}\.\.\./ }).first();
  await header.waitFor();
  if ((await header.textContent())?.includes('...')) return;
  await header.click();
  const dialog = page.getByRole('dialog');
  // EIP-6963 announcement and/or window.ethereum ("Injected")
  await dialog
    .getByRole('button', { name: /E2E Wallet|Injected/ })
    .first()
    .click();
  await page.getByRole('button', { name: short }).first().waitFor();
};
