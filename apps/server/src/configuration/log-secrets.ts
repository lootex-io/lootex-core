/**
 * The secret values this process has loaded, for the log redactor
 * (core/log/redact.ts, review 4 U21). Read here because this folder is where
 * the environment is read (lint R2); the auth secrets that come from
 * `<NAME>_FILE` are written back to process.env by configuration.module.ts
 * before anything logs.
 *
 * A variable counts as secret by its name: API keys, secrets, passwords,
 * tokens, private keys, and every RPC / database / service URL (a provider
 * key lives in the URL path or query; a password in its user info). From a
 * URL value the parts that may be a key on their own are added as well
 * (user info, long path segments, query values), so that the key is
 * redacted also where a library prints it without the URL around it.
 *
 * Review 6, X1: loading never fails open. A part that can not be
 * percent-decoded is kept raw (a decodable one is listed raw AND decoded);
 * one variable that can not be parsed is still listed whole and reported
 * ({@link SecretList.problems}); only the variables that ARE URL lists
 * ({@link URL_LIST_ENV_NAMES}) are split at commas. Nothing here throws on a
 * value; the boot self-test (core/log/redaction-self-test.ts) refuses a
 * production process whose list can not be built or does not redact.
 */
import '@/configuration/configuration.module';

/** names of variables whose value is a secret or contains one */
export const SECRET_ENV_NAME =
  /(^|_)(KEY|KEYS|SECRET|SECRETS|PASSWORD|PASSWD|PASS|TOKEN|TOKENS|PRIVATE|PRIVATE_KEY|MNEMONIC|CREDENTIALS?|DSN|AUTH)($|_)|PASSWORD$|PASSWD$|RPC_URL|_URL(_\w+)?$|^MORAILS_URL$/;

/**
 * The variables whose value is a comma-separated list of URLs: exactly those
 * common/utils/chain.config.ts reads with `list(…)` (a guard test compares
 * the two). Every other value is one secret, commas included.
 */
export const URL_LIST_ENV_NAMES: readonly string[] = [
  'CHAIN_RPC_URL_MAIN',
  'CHAIN_RPC_URL_BACKUP',
  'CHAIN_RPC_URL_EVENT_POLLER',
  'PRICE_FEED_RPC_URL',
];

/**
 * names whose whole value is a secret (a short one is reported): not `AUTH_*`
 * settings (`AUTH_COOKIE_SAMESITE=lax`) nor URLs. `PGPASSWORD` too (review 8,
 * Z2: `(^|_)PASSWORD` missed it).
 */
export const SECRET_VALUE_NAME =
  /(^|_)(KEY|KEYS|SECRET|SECRETS|PASSWORD|PASSWD|PASS|TOKEN|TOKENS|PRIVATE|PRIVATE_KEY|MNEMONIC|CREDENTIALS?)($|_)|PASSWORD$|PASSWD$/;

/** a bare scheme://host[:port] carries no secret (and is kept in logs) */
const BARE_ORIGIN = /^[a-z][a-z0-9+.-]*:\/\/[^/?#@]+\/?$/i;

/**
 * Variables named like a secret whose value is not one, each with why. Only
 * by exact name: a value's shape never exempts a secret-named variable.
 */
export const NOT_SECRET_NAMES: ReadonlyMap<string, string> = new Map([
  ['AUTH_JWT_COOKIE_KEY', "the session cookie's NAME (sent in clear in every Set-Cookie header)"],
]);

/**
 * Review 8, Z2: the exact literals that are never a secret (a flag a
 * secret-named setting may hold). Nothing else: a value that "looks like an
 * identifier" (`correct_horse_battery_staple_prod_key`) or a number
 * (`123456`) is a secret when its variable's name says so.
 */
const NON_SECRET_LITERAL = /^(true|false|yes|no|on|off|none|null|undefined)$/i;

/**
 * Settings that only match {@link SECRET_ENV_NAME} (`AUTH_*`, `*_URL`): their
 * value is searched for secrets (a URL's key), but a flag, a short number or
 * an identifier there is a setting (`AUTH_COOKIE_SAMESITE=lax`).
 */
const NOT_A_SECRET_SETTING = /^(true|false|yes|no|on|off|none|null|undefined|\d{1,6}|[a-z]+_[a-z_]+)$/i;

/** is `value` of variable `name` exempt from being a secret? */
const isExemptValue = (name: string, value: string): boolean =>
  SECRET_VALUE_NAME.test(name) ? NON_SECRET_LITERAL.test(value) : NOT_A_SECRET_SETTING.test(value) || BARE_ORIGIN.test(value);

/** shorter than this, a value would redact ordinary words in log lines */
export const MIN_SECRET_LENGTH = 8;


/** `text` percent-decoded, or undefined when it is not valid percent-encoding */
const tryDecode = (text: string): string | undefined => {
  try {
    return decodeURIComponent(text);
  } catch {
    return undefined;
  }
};

/** `part` as it is, and decoded when that differs and is possible */
const rawAndDecoded = (part: string): string[] => {
  const decoded = tryDecode(part);
  return decoded === undefined || decoded === part ? [part] : [part, decoded];
};

const isKeyLikeSegment = (segment: string) =>
  segment.length >= MIN_SECRET_LENGTH && /\d/.test(segment) && /[A-Za-z]/.test(segment);

/**
 * The same parts read from the text as written (the URL parser percent-
 * encodes characters such as `}` or a space, so its parts differ from what
 * a library prints): user info up to the last `@`, path
 * segments, query values.
 */
const rawPartsOfUrl = (value: string): string[] => {
  const sep = value.indexOf('://');
  if (sep < 0) return [];
  const afterScheme = value.slice(sep + 3);
  const parts: string[] = [];
  // the LAST `@` (as the redactor cuts user info, core/log/redact.ts): a
  // password with an unencoded `/`, `?`, `#` or `@` is still one part
  const at = afterScheme.lastIndexOf('@');
  if (at >= 0) {
    const userinfo = afterScheme.slice(0, at);
    const colon = userinfo.indexOf(':');
    for (const p of colon < 0 ? [userinfo] : [userinfo.slice(0, colon), userinfo.slice(colon + 1)]) {
      if (p) parts.push(...rawAndDecoded(p));
    }
  }
  // path and query read both after that `@` and as if there were no user
  // info (an `@` in the path): more parts, never fewer
  for (const rest of at >= 0 ? [afterScheme.slice(at + 1), afterScheme] : [afterScheme]) {
    const slash = rest.indexOf('/');
    const q = rest.search(/[?#]/);
    const path = slash < 0 || (q >= 0 && q < slash) ? '' : rest.slice(slash, q < 0 ? undefined : q);
    for (const segment of path.split('/')) {
      if (isKeyLikeSegment(segment)) parts.push(...rawAndDecoded(segment));
    }
    if (q >= 0) {
      for (const pair of rest.slice(q + 1).split(/[&#;]/)) {
        const v = pair.slice(pair.indexOf('=') + 1);
        if (v.length >= MIN_SECRET_LENGTH) parts.push(...rawAndDecoded(v));
      }
    }
  }
  return parts;
};

/** the parts of a URL value that may carry a key on their own (never throws) */
export const secretPartsOfUrl = (value: string): string[] => {
  const parts: string[] = rawPartsOfUrl(value);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return parts;
  }
  if (url.username) parts.push(...rawAndDecoded(url.username));
  if (url.password) parts.push(...rawAndDecoded(url.password));
  for (const segment of url.pathname.split('/')) {
    // a key-like path segment: long, with digits (".../v2/<key>", ".../<key>")
    if (isKeyLikeSegment(segment)) parts.push(...rawAndDecoded(segment));
  }
  try {
    url.searchParams.forEach((v) => {
      if (v.length >= MIN_SECRET_LENGTH) parts.push(v);
    });
  } catch {
    // keep what was found
  }
  return [...new Set(parts)];
};

/** what a secret-named variable's value is a secret of: the items to redact */
const itemsOf = (name: string, raw: string): string[] => {
  const whole = raw.trim();
  if (!URL_LIST_ENV_NAMES.includes(name)) return [whole];
  return [whole, ...raw.split(',').map((s) => s.trim())];
};

/** the secrets of one value (the value itself and the key-like parts of a URL) */
export const secretsOfValue = (name: string, raw: string): string[] => {
  const out: string[] = [];
  for (const item of itemsOf(name, raw)) {
    if (item.length < MIN_SECRET_LENGTH || isExemptValue(name, item)) continue;
    out.push(item);
    for (const part of secretPartsOfUrl(item)) out.push(part);
  }
  return out.filter((v) => v.length >= MIN_SECRET_LENGTH);
};

export type SecretList = {
  /** every secret value, longest first */
  values: string[];
  /** the secret values of each variable (for the self-test's report by name) */
  byName: Map<string, string[]>;
  /** variables whose value could not be parsed (listed raw instead) */
  problems: string[];
  /**
   * secret-named variables with a value too short to redact safely
   * (< MIN_SECRET_LENGTH, not an exact non-secret literal)
   */
  tooShort: string[];
  /**
   * review 8, Z2: secret-named variables ({@link SECRET_VALUE_NAME}) with a
   * value that is not an exact non-secret literal, not too short, yet no
   * secret listed for it: nothing would redact it and the boot canary would
   * not test it (production refuses to start)
   */
  uncovered: string[];
};

/**
 * The secret list of `source`. `parse` is for tests (a parser that throws);
 * a variable whose parse throws is listed with its raw value.
 */
export const loadSecretList = (
  source: Record<string, string | undefined>,
  parse: (name: string, raw: string) => string[] = secretsOfValue,
): SecretList => {
  const values = new Set<string>();
  const byName = new Map<string, string[]>();
  const problems: string[] = [];
  const tooShort: string[] = [];
  const uncovered: string[] = [];
  for (const [name, raw] of Object.entries(source)) {
    if (!SECRET_ENV_NAME.test(name) || NOT_SECRET_NAMES.has(name) || typeof raw !== 'string') continue;
    let secrets: string[];
    try {
      secrets = parse(name, raw);
    } catch {
      problems.push(name);
      secrets = raw.length > 0 ? [raw] : [];
    }
    const whole = raw.trim();
    const secretValued = SECRET_VALUE_NAME.test(name) && whole.length > 0 && !isExemptValue(name, whole);
    if (secretValued && whole.length < MIN_SECRET_LENGTH) {
      tooShort.push(name);
    } else if (secretValued && !secrets.includes(whole) && !secrets.includes(raw)) {
      // the whole value must itself be listed: then the canary tests it
      uncovered.push(name);
    }
    if (secrets.length === 0) continue;
    byName.set(name, secrets);
    for (const s of secrets) values.add(s);
  }
  return {
    values: [...values].sort((a, b) => b.length - a.length),
    byName,
    problems,
    tooShort,
    uncovered,
  };
};

/** every secret value of `source`, longest first (see {@link loadSecretList}) */
export const secretValuesOf = (source: Record<string, string | undefined>): string[] =>
  loadSecretList(source).values;

/** this process's environment */
export const processEnvironment = (): Record<string, string | undefined> =>
  process.env as Record<string, string | undefined>;

/** the secret values of this process (see {@link secretValuesOf}) */
export const loadedSecretValues = (): string[] => secretValuesOf(processEnvironment());
