/**
 * SameSite of the production session cookie (orchestrator default (e) of
 * review 4, NOT yet confirmed by the product owner):
 *
 *   - API and frontend certainly on the same site  -> SameSite=Lax  (+ Secure)
 *   - API and frontend on different sites           -> SameSite=None (+ Secure)
 *   - the API's public URL is not configured        -> None (the old default)
 *   - cannot be decided (sibling hosts, see below)  -> a production process
 *     with AUTH_LOCAL_COOKIE=false refuses to start until AUTH_COOKIE_SAMESITE
 *     says which (review 5, V12); elsewhere None
 *
 * Only a wrong Lax breaks anything: a Lax cookie is not sent on the
 * cross-site API call and sign-in silently does not stick. None works on
 * both kinds of deployment (it only gives up Lax's extra CSRF barrier). So
 * Lax is derived only when the site is certain without the Public Suffix
 * List, and None when the sites certainly differ:
 *
 *   1. the schemes must be equal (browsers use schemeful same-site);
 *   2. an IP address or a single-label host (localhost) is same-site only
 *      with exactly the same host;
 *   3. identical hosts                                       -> same
 *   4. otherwise take the longest common label suffix C of the two hosts;
 *      C with fewer than two labels ("com", "")              -> cross
 *      C in KNOWN_PUBLIC_SUFFIXES (co.uk, github.io, ...)    -> cross
 *   5. one host is C itself (example.com + api.example.com)  -> same
 *   6. siblings (app.example.com + api.example.com): same only when C is a
 *      registrable domain, which needs the suffix list (foo.co.uk +
 *      bar.co.uk share "co.uk", a public suffix)            -> undecided
 *
 * KNOWN_PUBLIC_SUFFIXES is a small, deliberately incomplete excerpt of the
 * Public Suffix List; it only turns some undecided pairs into a certain
 * "cross". Being incomplete can never produce a wrong Lax.
 *
 * There is no session revocation list: signing out clears the cookie, the
 * JWT itself stays valid until JWT_EXPIRES_IN (auth.controller.ts).
 */

export type CookieSameSite = 'lax' | 'none';

/** same: certainly one site; cross: certainly two; undecided: needs the Public Suffix List */
export type SiteRelation = 'same' | 'cross' | 'undecided';

/**
 * Excerpt of the Public Suffix List (https://publicsuffix.org): common
 * multi-label suffixes under which sibling hosts are different sites.
 * Incomplete on purpose (see above); add entries freely.
 */
export const KNOWN_PUBLIC_SUFFIXES: ReadonlySet<string> = new Set([
  // ICANN second-level suffixes
  'co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'ltd.uk', 'plc.uk', 'me.uk', 'net.uk',
  'com.au', 'net.au', 'org.au', 'edu.au', 'gov.au',
  'co.nz', 'org.nz', 'co.jp', 'ne.jp', 'or.jp', 'co.kr', 'or.kr',
  'com.tw', 'org.tw', 'net.tw', 'com.hk', 'com.cn', 'net.cn', 'org.cn',
  'com.sg', 'com.my', 'co.in', 'co.id', 'co.th', 'co.za',
  'com.br', 'com.mx', 'com.ar', 'com.tr',
  // private (hosting) suffixes
  'github.io', 'gitlab.io', 'vercel.app', 'netlify.app', 'pages.dev',
  'workers.dev', 'herokuapp.com', 'onrender.com', 'fly.dev', 'web.app',
  'firebaseapp.com', 'appspot.com', 'azurewebsites.net', 'cloudfront.net',
  'amplifyapp.com', 'up.railway.app', 'ngrok.io', 'ngrok-free.app',
]);

const isIpHost = (host: string): boolean =>
  /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(':');

/** longest common suffix of whole labels ("a.b.example.com", "c.example.com" -> "example.com") */
const commonLabelSuffix = (a: string, b: string): string => {
  const la = a.split('.');
  const lb = b.split('.');
  const out: string[] = [];
  for (let i = 1; i <= Math.min(la.length, lb.length); i += 1) {
    if (la[la.length - i] !== lb[lb.length - i]) break;
    out.unshift(la[la.length - i]);
  }
  return out.join('.');
};

/** host of an absolute http(s) URL, lower case, without brackets / trailing dot; null when not one */
const parse = (value: string | undefined | null): { scheme: string; host: string } | null => {
  if (!value) return null;
  try {
    const url = new URL(value.trim());
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
    if (!host) return null;
    return { scheme: url.protocol, host };
  } catch {
    return null;
  }
};

/**
 * Relation of the two URLs' sites by the rule above; null when either is
 * not an absolute http(s) URL.
 */
export const siteRelation = (
  appUrl: string | undefined | null,
  apiUrl: string | undefined | null,
): SiteRelation | null => {
  const a = parse(appUrl);
  const b = parse(apiUrl);
  if (!a || !b) return null;
  if (a.scheme !== b.scheme) return 'cross';
  if (a.host === b.host) return 'same';
  if (isIpHost(a.host) || isIpHost(b.host)) return 'cross';
  if (!a.host.includes('.') || !b.host.includes('.')) return 'cross';
  const common = commonLabelSuffix(a.host, b.host);
  if (common.split('.').length < 2) return 'cross';
  if (KNOWN_PUBLIC_SUFFIXES.has(common)) return 'cross';
  if (common === a.host || common === b.host) return 'same';
  return 'undecided';
};

/**
 * Orchestrator default of review 4 (NOT yet confirmed by the product owner):
 * a production process needs API_PUBLIC_URL as an absolute http(s) URL (the
 * cookie's SameSite is derived from it). Checked at configuration load
 * (configuration.module.ts validateConfig); other modes do not require it.
 */
export const apiPublicUrlProblems = (
  nodeEnv: string,
  apiPublicUrl: string | undefined | null,
): string[] => {
  if (nodeEnv !== 'production') return [];
  if (parse(apiPublicUrl)) return [];
  return [
    `API_PUBLIC_URL must be the public http(s) URL of the API in production (got "${(apiPublicUrl ?? '').trim()}"; docker-compose.prod.yml sets it from PUBLIC_API_BASE_URL)`,
  ];
};

const parseOverride = (override: string | undefined | null): CookieSameSite | 'invalid' | null => {
  const forced = (override ?? '').trim().toLowerCase();
  if (forced === '') return null;
  return forced === 'lax' || forced === 'none' ? forced : 'invalid';
};

/**
 * SameSite of the production (AUTH_LOCAL_COOKIE=false) session cookie.
 * `override` is AUTH_COOKIE_SAMESITE (lax | none); anything else is ignored
 * here (a production process refuses to start with it: cookieSameSiteProblems).
 * Lax only when the sites are certainly the same; None otherwise (an
 * undecided pair cannot reach here in production, see cookieSameSiteProblems).
 */
export const productionCookieSameSite = (
  appUrl: string | undefined | null,
  apiUrl: string | undefined | null,
  override?: string | undefined | null,
): CookieSameSite => {
  const forced = parseOverride(override);
  if (forced === 'lax' || forced === 'none') return forced;
  return siteRelation(appUrl, apiUrl) === 'same' ? 'lax' : 'none';
};

/**
 * Review 5, V12: a production process with the production cookie
 * (AUTH_LOCAL_COOKIE other than "true") refuses to start when
 * AUTH_COOKIE_SAMESITE is set to something other than lax/none, or is empty
 * while the SameSite cannot be derived (sibling hosts, rule 6 above).
 * Checked at configuration load (configuration.module.ts validateConfig).
 */
export const cookieSameSiteProblems = (config: {
  nodeEnv: string;
  authLocalCookie: string | undefined | null;
  appUrl: string | undefined | null;
  apiPublicUrl: string | undefined | null;
  override: string | undefined | null;
}): string[] => {
  if (config.nodeEnv !== 'production') return [];
  if (config.authLocalCookie === 'true') return [];
  const forced = parseOverride(config.override);
  if (forced === 'invalid') {
    return [`AUTH_COOKIE_SAMESITE must be "lax", "none" or empty (got "${(config.override ?? '').trim()}")`];
  }
  if (forced !== null) return [];
  const a = parse(config.appUrl);
  const b = parse(config.apiPublicUrl);
  if (!a || !b || siteRelation(config.appUrl, config.apiPublicUrl) !== 'undecided') return [];
  const common = commonLabelSuffix(a.host, b.host);
  return [
    `cannot tell whether APP_URL (${a.host}) and API_PUBLIC_URL (${b.host}) are the same site: ` +
      `that depends on whether "${common}" is a public suffix. Set AUTH_COOKIE_SAMESITE=lax when ` +
      `"${common}" is your own domain, AUTH_COOKIE_SAMESITE=none when it is a shared/public suffix ` +
      `(a Lax cookie there is never sent to the API and sign-in does not stick)`,
  ];
};
