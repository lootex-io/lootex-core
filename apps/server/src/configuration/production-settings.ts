/**
 * Review 6, X13 (class: the production profile inherits no development
 * default). docker-compose.prod.yml loads configs/.env.example, whose values
 * are the DEVELOPMENT defaults; a production process must not run on one of
 * them by accident. The settings below either have no safe production
 * meaning or used to fall back silently; with NODE_ENV=production every
 * server process refuses to start on them (configuration.module.ts
 * validateConfig). The full decision table (override in the prod profile vs.
 * refuse here) is in verification/decisions.md, "review 6, X13".
 *
 *   AUTH_LOCAL_COOKIE   empty or "false" only. "true" is the plain-HTTP dev
 *                       cookie: no Secure flag on an http APP_URL, always Lax,
 *                       and it switched off the SameSite boot check
 *                       (cookie-site.ts cookieSameSiteProblems). The prod
 *                       profile sets "false" itself; this catches every
 *                       other way of deploying.
 *   APP_URL,            absolute http(s) URLs; plain http only on a loopback
 *   API_PUBLIC_URL      host (localhost, 127.0.0.0/8, ::1). The production
 *                       cookie is Secure: a browser on an http, non-loopback
 *                       origin never stores it and sign-in silently fails.
 *   CORS_ORIGINS        the same rule per entry (app-origin.ts already refuses
 *                       entries that are not origins).
 *   THROTTLER_TRUST_PROXY  never "true" (every hop believed: any client picks
 *                       the address it is rate-limited under; .env.example).
 *   ORDER_SHAPE_SWEEP   empty, dry-run or enforce (a typo such as "enforced"
 *                       used to run as dry-run without a word).
 *   ORDER_SHAPE_SWEEP_MAX_SHARE  empty or a number 0-1 (it used to fall back
 *                       to 0.05 without a word).
 *
 * Only reads `config` (the env file merged with the process environment);
 * other modes are unaffected.
 */

const LOOPBACK_HOST = /^(localhost|127(\.\d{1,3}){3}|\[?::1\]?)$/i;

const text = (value: unknown): string =>
  typeof value === 'string' ? value.trim() : value === undefined || value === null ? '' : String(value).trim();

/** problem text for a URL that a production browser session cannot use; null when fine */
const urlProblem = (name: string, value: string, required: boolean): string | null => {
  if (value === '') return required ? `${name} must be set` : null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return `${name} must be an absolute http(s) URL (got "${value}")`;
  }
  if (url.protocol === 'https:') return null;
  if (url.protocol === 'http:' && LOOPBACK_HOST.test(url.hostname)) return null;
  if (url.protocol === 'http:') {
    return `${name} must be https in production (got "${url.origin}"): the session cookie is Secure and a browser never stores it for a plain-http site`;
  }
  return `${name} must be an absolute http(s) URL (got "${value}")`;
};

export const productionSettingProblems = (config: Record<string, unknown>): string[] => {
  if (text(config.NODE_ENV) !== 'production') return [];
  const problems: string[] = [];

  const localCookie = text(config.AUTH_LOCAL_COOKIE);
  if (localCookie !== '' && localCookie !== 'false') {
    problems.push(
      `AUTH_LOCAL_COOKIE must be empty or "false" in production (got "${localCookie}"): ` +
        '"true" is the plain-HTTP development cookie of configs/.env.example',
    );
  }

  for (const name of ['APP_URL', 'API_PUBLIC_URL'] as const) {
    // presence of API_PUBLIC_URL is cookie-site.ts apiPublicUrlProblems
    const problem = urlProblem(name, text(config[name]), false);
    if (problem) problems.push(problem);
  }
  for (const entry of text(config.CORS_ORIGINS).split(',').map((e) => e.trim()).filter(Boolean)) {
    const problem = urlProblem(`CORS_ORIGINS entry "${entry}"`, entry, false);
    if (problem) problems.push(problem);
  }

  if (text(config.THROTTLER_TRUST_PROXY).toLowerCase() === 'true') {
    problems.push(
      'THROTTLER_TRUST_PROXY=true believes every X-Forwarded-For hop in production: set the number of proxy hops (docker-compose.prod.yml: 1)',
    );
  }

  const sweep = text(config.ORDER_SHAPE_SWEEP).toLowerCase();
  if (sweep !== '' && sweep !== 'dry-run' && sweep !== 'enforce') {
    problems.push(`ORDER_SHAPE_SWEEP must be "dry-run" or "enforce" (got "${text(config.ORDER_SHAPE_SWEEP)}")`);
  }
  const share = text(config.ORDER_SHAPE_SWEEP_MAX_SHARE);
  if (share !== '') {
    const value = Number(share);
    if (!Number.isFinite(value) || value < 0 || value > 1) {
      problems.push(`ORDER_SHAPE_SWEEP_MAX_SHARE must be a number from 0 to 1 (got "${share}")`);
    }
  }
  return problems;
};
