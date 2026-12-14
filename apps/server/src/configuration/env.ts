// Importing the configuration module first makes ConfigModule.forRoot() load
// configs/.env into process.env before anything below is read (see
// common/utils/chain.config.ts for the same reason).
import '@/configuration/configuration.module';
import { parseAddressList } from '@/configuration/address-list';

/**
 * Environment variables that are read outside Nest's dependency injection
 * (module-level constants, decorators, plain functions). This file and
 * common/utils/chain.config.ts are the only places that touch `process.env`
 * (lint rule in apps/server/.eslintrc.cjs); inside services use
 * ConfigurationService. Every variable is documented in configs/.env.example.
 */
/** EVENT_POLLER_CONFIRMATIONS when it is not set (finding S11). */
export const DEFAULT_POLLER_CONFIRMATIONS = 5;

export const env = {
  /** APP_NAME: shown in the JWT issuer and the Swagger title */
  appName: (): string => process.env.APP_NAME || 'NFT Marketplace',

  /** AUTH_LOCAL_COOKIE=true: same-site cookie over plain HTTP (local setups) */
  authLocalCookie: (): boolean => process.env.AUTH_LOCAL_COOKIE === 'true',

  /** AUTH_COOKIE_DOMAIN: optional parent domain for the session cookie */
  authCookieDomain: (): string | undefined =>
    process.env.AUTH_COOKIE_DOMAIN || undefined,

  /**
   * API_PUBLIC_URL: the public URL browsers call the API at
   * (docker-compose.prod.yml passes PUBLIC_API_BASE_URL). With
   * AUTH_LOCAL_COOKIE=false it decides the session cookie's SameSite: Lax
   * when it is same-site with APP_URL, None otherwise or when unset
   * (configuration/cookie-site.ts).
   */
  apiPublicUrl: (): string | undefined =>
    (process.env.API_PUBLIC_URL ?? '').trim() || undefined,

  /** AUTH_COOKIE_SAMESITE=lax|none: overrides the derived SameSite (cookie-site.ts) */
  authCookieSameSite: (): string | undefined =>
    (process.env.AUTH_COOKIE_SAMESITE ?? '').trim() || undefined,

  /** NODE_ENV (development | production | test) */
  nodeEnv: (): string => process.env.NODE_ENV || 'development',

  /**
   * APP_URL: where the frontend is served (scheme://host[:port]). The wallet
   * sign-in message is bound to its host and origin, and it is the default
   * CORS / Origin allow-list. Default http://localhost:3000.
   */
  appUrl: (): string => process.env.APP_URL || 'http://localhost:3000',

  /**
   * CORS_ORIGINS: comma-separated origins allowed to call the API from a
   * browser with the session cookie. Empty = the origin of APP_URL.
   */
  corsOrigins: (): string => process.env.CORS_ORIGINS || '',

  /**
   * LISTEN_HOST: the address the API listens on. Empty = every interface
   * (Node's default). configs/.env.example sets 127.0.0.1 for `pnpm dev`;
   * docker-compose.yml sets 0.0.0.0 inside the container.
   */
  listenHost: (): string | undefined => process.env.LISTEN_HOST || undefined,

  /**
   * PUBLISHED_BIND_ADDRESS: under Docker Compose, the host interface the API
   * port is published on (docker-compose.yml passes BIND_ADDRESS). Used only by
   * the auth secrets boot check.
   */
  publishedBindAddress: (): string | undefined =>
    process.env.PUBLISHED_BIND_ADDRESS || undefined,

  /** JWT_SECRET / AUTH_COOKIE_SECRET / JWT_ALGORITHM / SSR_FORWARD_SECRET, for the boot check */
  authSecrets: (): {
    jwtSecret: string | undefined;
    cookieSecret: string | undefined;
    jwtAlgorithm: string | undefined;
    ssrForwardSecret: string | undefined;
  } => ({
    jwtSecret: process.env.JWT_SECRET,
    cookieSecret: process.env.AUTH_COOKIE_SECRET,
    jwtAlgorithm: process.env.JWT_ALGORITHM,
    ssrForwardSecret: env.ssrForwardSecret(),
  }),

  /**
   * SSR_FORWARD_SECRET (or SSR_FORWARD_SECRET_FILE, configuration/secret-files.ts):
   * shared with the frontend server. A request whose `X-SSR-Auth` equals it
   * is counted by the rate limiter under its `X-Visitor-IP` (decision of
   * 2026-12-08, common/guards/ssr-visitor.ts). Unset / empty: off.
   */
  ssrForwardSecret: (): string | undefined =>
    (process.env.SSR_FORWARD_SECRET ?? '').trim() || undefined,

  /** CHAIN_SEAPORT_ADDRESS (comma-separated), lower case */
  chainSeaportAddresses: (): string[] =>
    parseAddressList(process.env.CHAIN_SEAPORT_ADDRESS),

  /**
   * SERVICE_FEE_ADDRESS / SERVICE_FEE_RATE (percent): the operator's fee.
   * A configured Seaport address is never the recipient (review 4,
   * orchestrator default, NOT yet confirmed by the product owner): it reads
   * as empty, i.e. no operator fee (production refuses to start instead,
   * configuration/service-fee.ts).
   */
  serviceFeeAddress: (): string => {
    const address = (process.env.SERVICE_FEE_ADDRESS || '').trim().toLowerCase();
    return env.chainSeaportAddresses().includes(address) ? '' : address;
  },
  // the raw text: common/utils/constants.ts parses it with parseFeePercent
  // (W5-H2), so a value the order-shape check refuses stops the API at start
  serviceFeeRate: (): string => (process.env.SERVICE_FEE_RATE ?? '').trim() || '0',

  /** NFT_POLLER_WHITELIST_<CHAIN> (the name depends on the chain): the indexed collections */
  curatedProjects: (): string | undefined => process.env.NFT_CURATED_PROJECTS,
  nftWhitelist: (envName: string): string | undefined => process.env[envName],

  /**
   * EVENT_POLLER_CONFIRMATIONS: how many blocks behind the head the pollers
   * stay (reorg margin, and slack for a load-balanced RPC endpoint whose
   * nodes lag each other; decision 11, finding S11). Unset or empty: 5 (10 s
   * on a 2 s L2 such as Soneium). An explicit 0 reads up to the head.
   */
  pollerConfirmations: (): number => {
    const raw = process.env.EVENT_POLLER_CONFIRMATIONS;
    if (raw === undefined || raw.trim() === '') return DEFAULT_POLLER_CONFIRMATIONS;
    const value = Number(raw);
    return Number.isInteger(value) && value >= 0 ? value : DEFAULT_POLLER_CONFIRMATIONS;
  },

  /**
   * EVENT_POLLER_STALL_ALERT_AFTER: after this many transient failures in a
   * row (RPC endpoint / network / database) one event is reported as STALLED
   * at error level and flagged `stalled` in poller_dead_letter. It is not
   * parked (S7c); the poller waits for it. Default 30 (~25 min with the
   * default 60 s backoff cap).
   */
  pollerStallAlertAfter: (): number => {
    const value = Number(process.env.EVENT_POLLER_STALL_ALERT_AFTER);
    return Number.isInteger(value) && value >= 1 ? value : 30;
  },

  /**
   * ORDER_SHAPE_SWEEP: what the start-up shape sweep of stored open orders
   * does (statechart T13). `dry-run` (default): count and log only.
   * `enforce`: invalidate them. Anything else is `dry-run`.
   */
  orderShapeSweepMode: (): 'dry-run' | 'enforce' =>
    `${process.env.ORDER_SHAPE_SWEEP ?? ''}`.trim().toLowerCase() === 'enforce'
      ? 'enforce'
      : 'dry-run',

  /**
   * ORDER_SHAPE_SWEEP_MAX_SHARE: the sweep changes nothing when more than
   * this share (0-1) of the open orders would be invalidated. Default 0.05.
   */
  orderShapeSweepMaxShare: (): number => {
    const raw = process.env.ORDER_SHAPE_SWEEP_MAX_SHARE;
    const value = Number(raw);
    return raw !== undefined && raw.trim() !== '' && Number.isFinite(value) && value >= 0 && value <= 1
      ? value
      : 0.05;
  },

  /**
   * EVENT_POLLER_MAX_ATTEMPTS: how often a poller tries one event (or one
   * NFT transfer) before it parks it in poller_dead_letter and moves on.
   * Default 20; at least 1.
   */
  pollerMaxAttempts: (): number => {
    const value = Number(process.env.EVENT_POLLER_MAX_ATTEMPTS);
    return Number.isInteger(value) && value >= 1 ? value : 20;
  },

  /**
   * Review 9 S1: the budget of the SIDE re-derivations (the open listings of
   * a token that changed hands) inside one poller event and one poller
   * round. What does not fit is deferred to the persisted retry path
   * (poller_dead_letter 'order-revalidate'); the event itself is applied
   * and the progress saved.
   *   EVENT_POLLER_SIDE_MAX_PER_EVENT   orders per event (default 20)
   *   EVENT_POLLER_SIDE_EVENT_BUDGET_MS time per event (default 10000)
   *   EVENT_POLLER_SIDE_ROUND_BUDGET_MS time per round, all events (default 120000)
   */
  pollerSideMaxPerEvent: (): number => {
    const value = Number(process.env.EVENT_POLLER_SIDE_MAX_PER_EVENT);
    return Number.isInteger(value) && value >= 1 ? value : 20;
  },
  pollerSideEventBudgetMs: (): number => {
    const value = Number(process.env.EVENT_POLLER_SIDE_EVENT_BUDGET_MS);
    return Number.isFinite(value) && value >= 1 ? value : 10_000;
  },
  pollerSideRoundBudgetMs: (): number => {
    const value = Number(process.env.EVENT_POLLER_SIDE_ROUND_BUDGET_MS);
    return Number.isFinite(value) && value >= 1 ? value : 120_000;
  },

  /**
   * EVENT_POLLER_MAX_RUN_MS: a poller round still running after this long
   * is told to stop by the watchdog (common/utils/run-exclusive.ts). Default
   * 1200000 (20 min); tests scale it down (review 9 S1).
   */
  pollerMaxRunMs: (): number => {
    const value = Number(process.env.EVENT_POLLER_MAX_RUN_MS);
    return Number.isFinite(value) && value >= 1000 ? value : 20 * 60 * 1000;
  },

  /**
   * EVENT_POLLER_RETRY_MAX_BACKOFF_MS: the longest wait between two attempts
   * of a failing event (the wait doubles from 1 s). Default 60000.
   */
  pollerMaxBackoffMs: (): number => {
    const value = Number(process.env.EVENT_POLLER_RETRY_MAX_BACKOFF_MS);
    return Number.isFinite(value) && value >= 0 ? value : 60_000;
  },

  /**
   * OPERATOR_TOKEN: secret for the operator HTTP views (second review S19:
   * `GET orders/event-poller/dead-letters`), sent as `X-Operator-Token`.
   * Unset, empty or shorter than OPERATOR_TOKEN_MIN_LENGTH: those routes
   * answer 404 (use the SQL in README, "Operator notes").
   */
  operatorToken: (): string | undefined => {
    const value = (process.env.OPERATOR_TOKEN ?? '').trim();
    return value.length >= OPERATOR_TOKEN_MIN_LENGTH ? value : undefined;
  },

  /**
   * THROTTLER_TRUST_PROXY: which peers' X-Forwarded-For the API believes
   * (Express `trust proxy`), i.e. whose client address the rate limiter
   * counts. Unset / empty / `false` = nobody (third review T16: the old
   * default believed any loopback / private-network peer, so another
   * container on the Docker network chose the address it was counted under).
   * A number = that many proxy hops (docker-compose.prod.yml sets 1 for the
   * one TLS reverse proxy in front); a list such as `loopback, uniquelocal`
   * or addresses / CIDRs = those peers.
   */
  trustProxy: (): boolean | number | string => {
    const raw = (process.env.THROTTLER_TRUST_PROXY ?? '').trim();
    if (raw === '') return false;
    if (raw === 'false') return false;
    if (raw === 'true') return true;
    if (/^\d+$/.test(raw)) return Number(raw);
    return raw;
  },

  /**
   * ORIGIN_GUARD_ALLOW_SAME_SITE=true: a cookie-carrying write without Origin
   * and Referer also passes with `Sec-Fetch-Site: same-site` (a sibling
   * subdomain of the frontend), not only `same-origin`. Default off (third
   * review T18); anything but `true` is off.
   */
  originGuardAllowSameSite: (): boolean =>
    (process.env.ORIGIN_GUARD_ALLOW_SAME_SITE ?? '').trim().toLowerCase() ===
    'true',
};

/** OPERATOR_TOKEN shorter than this is treated as unset. */
export const OPERATOR_TOKEN_MIN_LENGTH = 32;
