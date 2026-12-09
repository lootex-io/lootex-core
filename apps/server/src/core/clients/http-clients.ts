/**
 * Review 8, class A rule A1: the ONE place the outbound HTTP clients are
 * configured (core/clients/clients.a1.spec.ts fails on `axios.create`, a bare
 * `axios.get/post/...`, a global `fetch(` or an unconfigured `HttpModule`
 * anywhere else).
 *
 *  - `HttpClientModule`: Nest's HttpService (axios) with a default timeout
 *    and a redirect bound; every `HttpService` injected in the app comes from
 *    it (as found: `HttpModule` with axios' default - no timeout at all);
 *  - optional NFT data providers (Alchemy, NFTScan, Moralis) go through
 *    `providerGet` (core/third-party-api/gateway/provider-fetch.ts) with
 *    PROVIDER_REQUEST_TIMEOUT_MS per attempt and PROVIDER_429_ATTEMPTS;
 *  - URLs that come from contracts / metadata go through safe-fetch
 *    (common/safe-fetch/safe-fetch.ts: one deadline covers DNS, connect,
 *    redirects and body).
 */
import { HttpModule } from '@nestjs/axios';

export const HTTP_REQUEST_TIMEOUT_MS = 10_000;
export const HTTP_MAX_REDIRECTS = 3;

export const PROVIDER_REQUEST_TIMEOUT_MS = 15_000;
export const PROVIDER_429_ATTEMPTS = 3;

export const HTTP_CLIENT_OPTIONS = Object.freeze({
  timeout: HTTP_REQUEST_TIMEOUT_MS,
  maxRedirects: HTTP_MAX_REDIRECTS,
});

/** The configured HttpModule; import this instead of `HttpModule`. */
export const HttpClientModule = HttpModule.register({ ...HTTP_CLIENT_OPTIONS });
