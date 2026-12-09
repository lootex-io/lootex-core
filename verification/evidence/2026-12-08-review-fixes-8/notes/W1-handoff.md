# W1 handoffs (round 8)

## H1 -> W2 (`apps/server/src/api/v3/order/order.service.ts`): viem clients through the RPC factory (A1)

Why: the two viem clients are built with viem defaults (10 s timeout, 3 retries with backoff, the first one
with `http()` and the URL only in the chain definition). The A1 guard (`core/clients/clients.a1.spec.ts`)
carries a temporary exemption for this file; `RpcHandlerService.createViemPublicClient(chainId)` (W1, added
this round) builds the same client through `core/clients/rpc-clients.ts` (10 s, 1 retry).

1. Around line 1345, replace

```ts
    // 2. Fallback to RPC Validation (Smart Account / Bulk Order)
    // 建立 RPC 連線
    const customChain = defineChain({
      id: chainId,
      name: 'CustomChain',
      nativeCurrency: { name: 'Custom', symbol: 'Custom', decimals: 18 },
      rpcUrls: {
        default: { http: [this.rpcHandlerService.getRpcUrl(chainId)] },
      },
    });

    const client = createPublicClient({
      chain: customChain,
      transport: http(),
    });
```

with

```ts
    // 2. Fallback to RPC Validation (Smart Account / Bulk Order)
    // review 8, A1: the one RPC factory (core/clients/rpc-clients.ts)
    const client = this.rpcHandlerService.createViemPublicClient(chainId);
```

2. In `verifySignature`, replace

```ts
    const client = createPublicClient({
      transport: http(this.rpcHandlerService.getRpcUrl(chainId)),
    });
```

with

```ts
    const client = this.rpcHandlerService.createViemPublicClient(chainId);
```

3. In the `from 'viem'` import, drop `createPublicClient`, `defineChain` and `http` if nothing else uses them
   (`encodeFunctionData` stays).

4. Then delete the `'api/v3/order/order.service.ts'` entry of `EXEMPT` in
   `apps/server/src/core/clients/clients.a1.spec.ts` (W1's file; the coordinator may do it). The test
   "every exemption is still needed" fails until it is deleted, by design.

## H2 -> owner of `apps/server/src/api/v3/explore/proxy/explore-queue.spec.ts` (coordinator?)

Why: Z1 - a cache hit of `@CacheOrQueue` now queues its refresh WITHOUT awaiting it (the cached answer is
served first). This spec asserted the job synchronously after `await proxy[method](...)`; it fails
(`queued.length` 0) on the fixed code. Same edit W1 made in `core/bull-queue/refresh-queue.spec.ts`.

Replace

```ts
      await proxy[method]({ limit: 1, page: 1 });
      expect(queued.length).toBe(1);
```

with

```ts
      await proxy[method]({ limit: 1, page: 1 });
      // review 8, Z1: the refresh is queued without being awaited; let it run
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(queued.length).toBe(1);
```

## H3 -> coordinator (`apps/server/src/core/third-party-api/gateway/provider-fetch.ts`, not assigned this round)

Why: A1 - the default per-attempt timeout of the optional NFT providers is 60 s and 5 attempts on 429.
NFTScan and Alchemy now pass `PROVIDER_REQUEST_TIMEOUT_MS` (15 s) explicitly (W1); Moralis still uses the
default. Make the default the factory's:

Replace

```ts
  { provider, headers, attempts = 5, retryDelayMs = 1000, timeoutMs = 60_000 }: ProviderGetOptions,
```

with

```ts
  { provider, headers, attempts = 5, retryDelayMs = 1000, timeoutMs = PROVIDER_REQUEST_TIMEOUT_MS }: ProviderGetOptions,
```

and add `import { PROVIDER_REQUEST_TIMEOUT_MS } from '@/core/clients/http-clients';`.
