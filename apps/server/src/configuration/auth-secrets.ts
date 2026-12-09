import { Logger } from '@nestjs/common';
import { env } from '@/configuration/env';

/** Shortest JWT / cookie secret accepted in production. */
export const MIN_SECRET_LENGTH = 32;

/** JWT algorithms the server signs and accepts (HMAC with JWT_SECRET). */
export const ALLOWED_JWT_ALGORITHMS = ['HS256', 'HS384', 'HS512'] as const;

/**
 * Values that are known to the world: the ones in configs/.env.example and
 * the usual stand-ins. Compared case-insensitively; anything that starts with
 * "change-me" / "changeme" / "replace-me" counts too.
 */
const PLACEHOLDERS = new Set([
  'change-me-jwt-secret',
  'change-me-cookie-secret',
  'secret',
  'jwt-secret',
  'jwt_secret',
  'cookie-secret',
  'cookie_secret',
  'password',
  'changeme',
  'test',
  'development',
  'your-secret',
  'your_secret',
  'mysecret',
]);
const PLACEHOLDER_PREFIX = /^(change[-_ ]?me|replace[-_ ]?me|your[-_ ]secret)/i;

export const isPlaceholderSecret = (value: string): boolean =>
  PLACEHOLDERS.has(value.trim().toLowerCase()) ||
  PLACEHOLDER_PREFIX.test(value.trim());

export type AuthSecretsInput = {
  jwtSecret: string | undefined;
  cookieSecret: string | undefined;
  jwtAlgorithm: string | undefined;
  /** optional; undefined = not configured (the feature is off) */
  ssrForwardSecret?: string | undefined;
};

/**
 * True when SSR_FORWARD_SECRET is usable: at least MIN_SECRET_LENGTH
 * characters and no placeholder. The rate limiter ignores X-Visitor-IP
 * otherwise, whatever the request sends.
 */
export const isUsableSsrForwardSecret = (
  value: string | undefined,
): value is string =>
  typeof value === 'string' &&
  value.length >= MIN_SECRET_LENGTH &&
  !isPlaceholderSecret(value);

/** Every problem with the auth secrets, in words an operator can act on. */
export const authSecretProblems = (input: AuthSecretsInput): string[] => {
  const problems: string[] = [];
  const check = (name: string, value: string | undefined) => {
    if (!value) {
      problems.push(`${name} is not set`);
    } else if (isPlaceholderSecret(value)) {
      problems.push(`${name} is a placeholder value`);
    } else if (value.length < MIN_SECRET_LENGTH) {
      problems.push(
        `${name} is shorter than ${MIN_SECRET_LENGTH} characters (${value.length})`,
      );
    }
  };
  check('JWT_SECRET', input.jwtSecret);
  check('AUTH_COOKIE_SECRET', input.cookieSecret);
  if (input.jwtSecret && input.jwtSecret === input.cookieSecret) {
    problems.push('JWT_SECRET and AUTH_COOKIE_SECRET are the same value');
  }
  // optional (unset = the SSR visitor address is not forwarded), but when set
  // it must be as strong as the others, and never one of them: the frontend
  // server holds it
  if (input.ssrForwardSecret !== undefined) {
    check('SSR_FORWARD_SECRET', input.ssrForwardSecret);
    if (
      input.ssrForwardSecret &&
      (input.ssrForwardSecret === input.jwtSecret ||
        input.ssrForwardSecret === input.cookieSecret)
    ) {
      problems.push(
        'SSR_FORWARD_SECRET must differ from JWT_SECRET and AUTH_COOKIE_SECRET (the frontend server holds it)',
      );
    }
  }
  if (
    !ALLOWED_JWT_ALGORITHMS.includes(
      input.jwtAlgorithm as (typeof ALLOWED_JWT_ALGORITHMS)[number],
    )
  ) {
    problems.push(
      `JWT_ALGORITHM must be one of ${ALLOWED_JWT_ALGORITHMS.join(', ')} (got "${input.jwtAlgorithm ?? ''}")`,
    );
  }
  return problems;
};

export type AuthSecretsVerdict =
  | { action: 'ok' }
  | { action: 'warn'; message: string }
  | { action: 'refuse'; message: string };

/**
 * Where the API can be reached from, for the boot check.
 *  - listenHost: the address the process listens on (LISTEN_HOST); undefined
 *    = Node's default, every interface.
 *  - publishedAddress: under Docker Compose, the host interface the API port
 *    is published on (PUBLISHED_BIND_ADDRESS, set by docker-compose.yml from
 *    BIND_ADDRESS). Inside a container the process must listen on 0.0.0.0, so
 *    this, when set, is what decides.
 *  - appUrl: APP_URL, where browsers reach the frontend.
 */
export type ApiExposure = {
  listenHost?: string;
  publishedAddress?: string;
  appUrl: string;
};

const isLoopbackHost = (host: string): boolean => {
  const h = host.trim().toLowerCase().replace(/^\[|\]$/g, '');
  return (
    h === 'localhost' ||
    h === '::1' ||
    h === '0:0:0:0:0:0:0:1' ||
    /^127(\.\d{1,3}){3}$/.test(h) ||
    /^::ffff:127(\.\d{1,3}){3}$/.test(h)
  );
};

/** Why the API is reachable from other machines; empty = loopback only. */
export const exposureReasons = (exposure: ApiExposure): string[] => {
  const reasons: string[] = [];
  const bind = exposure.publishedAddress?.trim() || exposure.listenHost?.trim();
  if (!bind) {
    reasons.push('the API listens on every interface (LISTEN_HOST is not set)');
  } else if (!isLoopbackHost(bind)) {
    reasons.push(`the API is bound to ${bind}`);
  }
  let appHost: string | null = null;
  try {
    appHost = new URL(exposure.appUrl).hostname;
  } catch {
    appHost = null;
  }
  if (!appHost || !isLoopbackHost(appHost)) {
    reasons.push(`APP_URL (${exposure.appUrl}) is not a loopback address`);
  }
  return reasons;
};

/**
 * Refuses to boot with a missing, short or placeholder secret (anyone who
 * knows it can mint a session for any account) in production, and in every
 * other mode as soon as the API is reachable beyond this machine (a dev stack
 * started with BIND_ADDRESS=0.0.0.0 or a public APP_URL is a public stack).
 * A loopback-only development API boots with one loud warning; a
 * loopback-only test API boots quietly.
 */
export const judgeAuthSecrets = (
  nodeEnv: string,
  input: AuthSecretsInput,
  exposure: ApiExposure,
): AuthSecretsVerdict => {
  const problems = authSecretProblems(input);
  if (problems.length === 0) return { action: 'ok' };
  const message =
    `Auth secrets are unsafe: ${problems.join('; ')}. ` +
    `Generate each with \`openssl rand -hex 32\` (configs/.env.example).`;
  if (nodeEnv === 'production')
    return { action: 'refuse', message: `Refusing to start in production. ${message}` };
  const reasons = exposureReasons(exposure);
  if (reasons.length > 0)
    return {
      action: 'refuse',
      message:
        `Refusing to start: the API is reachable beyond this machine (${reasons.join('; ')}). ` +
        message,
    };
  if (nodeEnv === 'test') return { action: 'ok' };
  return { action: 'warn', message };
};

let warned = false;

/**
 * Called once at API start (main.ts) before anything else is built: throws
 * when the verdict is refuse, prints one warning for a loopback dev API.
 */
export const enforceAuthSecrets = (
  warn: (message: string) => void = (message) =>
    new Logger('AuthSecrets').warn(message),
): void => {
  const verdict = judgeAuthSecrets(env.nodeEnv(), env.authSecrets(), {
    listenHost: env.listenHost(),
    publishedAddress: env.publishedBindAddress(),
    appUrl: env.appUrl(),
  });
  if (verdict.action === 'refuse') {
    throw new Error(verdict.message);
  }
  if (verdict.action === 'warn' && !warned) {
    warned = true;
    const bar = '!'.repeat(78);
    warn(
      `\n${bar}\n!! INSECURE DEVELOPMENT SETUP: ${verdict.message}\n` +
        `!! Allowed only because the API is reachable from this machine alone; with\n` +
        `!! NODE_ENV=production, a non-loopback bind or a public APP_URL it refuses to start.\n${bar}\n`,
    );
  }
};
