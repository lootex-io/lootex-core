import { createHash } from 'crypto';
import { HttpService } from '@nestjs/axios';
import { firstValueFrom } from 'rxjs';
import { urlsToHost } from '@/core/exception/redact';
import { PROVIDER_REQUEST_TIMEOUT_MS } from '@/core/clients/http-clients';

/**
 * Review 6, X12 / class 9 (optional NFT data providers: Alchemy, Moralis,
 * NFTScan). The ONE way they make an HTTP request (provider-clients.spec.ts
 * fails on `httpService.get(` anywhere else in third-party-api/ outside
 * rpc/):
 *  - only an HTTP 429 is retried (up to `attempts`, `retryDelayMs` apart,
 *    `headers(attempt)` may switch to a backup key); any other status, a
 *    network failure, and a 429 on the last attempt is THROWN - never
 *    `undefined`, which callers read as "no NFTs" or crash on with a
 *    TypeError;
 *  - the error message names the provider and the status only: no URL path
 *    or query (a key may be in it), no request object or headers (as found,
 *    Moralis and NFTScan put `JSON.stringify(response.request)` in the
 *    message - circular, so a TypeError, and with the key header in it).
 * As found Moralis / NFTScan checked `status >= 299` before `=== 429`, so
 * their 429 branch was dead (axios throws on non-2xx anyway).
 */
export type ProviderGetOptions = {
  provider: string;
  headers?: (attempt: number) => Record<string, string>;
  attempts?: number;
  retryDelayMs?: number;
  timeoutMs?: number;
};

export class ProviderHttpError extends Error {
  constructor(readonly provider: string, readonly status: number | undefined, detail: string) {
    super(`${provider} ${detail}`);
  }
}

export async function providerGet<T = any>(
  http: HttpService,
  url: string,
  { provider, headers, attempts = 5, retryDelayMs = 1000, timeoutMs = PROVIDER_REQUEST_TIMEOUT_MS }: ProviderGetOptions,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    let status: number | undefined;
    let data: T | undefined;
    try {
      const response = await firstValueFrom(
        http.get(url, {
          headers: { Accept: 'application/json', ...(headers?.(attempt) ?? {}) },
          timeout: timeoutMs,
          validateStatus: () => true,
        }),
      );
      status = response.status;
      data = response.data;
    } catch (e) {
      status = e?.response?.status ?? e?.status;
      if (status === undefined) {
        throw new ProviderHttpError(
          provider,
          undefined,
          `request failed: ${urlsToHost(String(e?.code ?? e?.message ?? e))}`,
        );
      }
    }
    if (status >= 200 && status < 300) {
      return data as T;
    }
    if (status !== 429 || attempt >= attempts) {
      throw new ProviderHttpError(provider, status, `answered HTTP ${status}`);
    }
    await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
  }
}

/**
 * A key in a Redis key name or a log line: a short digest, never the key
 * (review 6, X12: Moralis counted its usage under `moralis_used_count:<key>`).
 */
export const keyTag = (key: string | undefined): string =>
  key ? createHash('sha256').update(key).digest('hex').slice(0, 12) : 'none';

/**
 * The provider's name for `chainId`, or a clear error (review 6, X12: an
 * unsupported chain became `chain=undefined` / `https://undefined.…` in the
 * URL, or a TypeError).
 */
export const requireChain = (provider: string, chainId: number, name: string | undefined | null): string => {
  if (!name) {
    throw new Error(`${provider} does not serve chain ${chainId}`);
  }
  return name;
};

/** NFTs to ask for in the next page: `pageSize`, but never past `nftLimit` in all. */
export const nextPageSize = (pageSize: number, nftLimit: number, have: number) =>
  Math.max(0, Math.min(pageSize, nftLimit - have));
