/**
 * The one log redactor (review 4, U21; review 5, V2 / V4 / V16). Every line
 * any process writes goes through it ONCE, at the logger's destination
 * (core/log/pino-options.ts: the sink redacts the final serialized line), so
 * a call site can not forget it:
 *
 *   - URLs lose user info, query and fragment; the path stays for content
 *     URLs (ipfs:, ar:, an https metadata host: an import-failure line says
 *     which token URI failed) and goes for RPC / provider hosts (the hosts of
 *     the configured service URLs, hosts named like a node or a provider),
 *     for non-web schemes (ws, postgres, redis, …) and wherever a path
 *     segment looks like a key (V16);
 *   - a credential-like `name: value` / `name=value` / `"name":"value"`
 *     (password, authorization, cookie, private key, mnemonic, …) loses its
 *     whole value, to the closing quote or the end of the line (V4);
 *     `?key=` / `&token=` / `;secret=` query parameters lose theirs;
 *   - JWTs, `Bearer <token>` and PEM private-key blocks anywhere;
 *   - the secret values this process loaded (configuration/log-secrets.ts),
 *     also JSON-escaped (once, twice, the pino way) and URL-encoded; before
 *     the other steps (non-URL values) and after them (all values).
 *
 * Review 6 (X1 / X10): a secret source that throws is never cached as an
 * empty list; redacting a valid JSON line gives a valid JSON line (a
 * credential key's non-string value becomes the string "<redacted>", a
 * replacement never splits a JSON escape); every object is shaped, class
 * instances included. Every process proves it at boot on its own secrets
 * (redaction-self-test.ts); x10-redaction-properties.spec.ts checks both
 * properties with fast-check.
 *
 * What runs before the sink (the pino hook, AppLogger) only shapes values
 * ({@link prepareForLog}: Error objects to plain objects, credential-named
 * fields masked, strings and keys clipped), it does not redact text again.
 * Paths outside the logger (the console logger before the app exists,
 * uncaught errors) call {@link redactText} / {@link redactForLog} themselves.
 *
 * V2: everything here runs on attacker-controlled text (a whitelist error
 * names the request's JSON key). Every step is linear in its input (no
 * pattern with nested or adjacent quantifiers; URLs and credential values
 * are found with indexOf and character scans), every string is clipped
 * before it is redacted, and a line is at most MAX_LOG_LINE characters.
 * v2-redact-linear-time.spec.ts drives every entry point with inputs built
 * against each pattern, up to 2 MB.
 */
import { IncomingMessage, ServerResponse } from 'node:http';
import { loadedSecretValues } from '@/configuration/log-secrets';

export const REDACTED = '<redacted>';

/** the longest string a log call keeps (longer ones are clipped) */
export const MAX_LOG_STRING = 16 * 1024;
/** the longest object key a log call keeps */
export const MAX_LOG_KEY = 128;
/** the longest line written; a longer one is replaced by a JSON line with its (redacted) head */
export const MAX_LOG_LINE = 64 * 1024;
/** what such a replacement keeps of the line */
const LINE_HEAD = 8 * 1024;

// ---------------------------------------------------------------- characters

const isLetter = (c: number) => (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
const isDigit = (c: number) => c >= 48 && c <= 57;
const isWordChar = (c: number) => isLetter(c) || isDigit(c) || c === 95; // [A-Za-z0-9_]
/** [a-z0-9+.-] (case-insensitive) */
const isSchemeChar = (c: number) => isLetter(c) || isDigit(c) || c === 43 || c === 46 || c === 45;
/** what JavaScript's \s matches */
const isSpace = (c: number) =>
  (c >= 9 && c <= 13) ||
  c === 32 ||
  c === 0x85 ||
  c === 0xa0 ||
  c === 0x1680 ||
  (c >= 0x2000 && c <= 0x200a) ||
  c === 0x2028 ||
  c === 0x2029 ||
  c === 0x202f ||
  c === 0x205f ||
  c === 0x3000 ||
  c === 0xfeff;
/** a URL ends at whitespace, quotes, brackets, a backslash (a JSON escape) or a comma */
const URL_END = new Set([...'"\'<>`)]},\\'].map((ch) => ch.charCodeAt(0)));
const isUrlEnd = (c: number) => isSpace(c) || URL_END.has(c);

// ---------------------------------------------------------------------- URLs

/**
 * Every `scheme://…` token of `text` (as `\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>`)\]},\\]+`
 * would find it), replaced by `replace(token)`. Linear: each `://` is found
 * once with indexOf; the scheme is scanned backwards only as far as the end
 * of the previous token or separator, the body forwards once.
 */
export const mapUrls = (text: string, replace: (url: string) => string): string => {
  let out = '';
  let copied = 0;
  let from = 0;
  for (;;) {
    const sep = text.indexOf('://', from);
    if (sep < 0) break;
    from = sep + 1;
    let s = sep;
    while (s > copied && isSchemeChar(text.charCodeAt(s - 1))) s--;
    let start = -1;
    for (let p = s; p < sep; p++) {
      if (isLetter(text.charCodeAt(p)) && (p === 0 || !isWordChar(text.charCodeAt(p - 1)))) {
        start = p;
        break;
      }
    }
    if (start < 0) continue;
    let end = sep + 3;
    while (end < text.length && !isUrlEnd(text.charCodeAt(end))) end++;
    if (end === sep + 3) continue;
    out += text.slice(copied, start) + replace(text.slice(start, end));
    copied = end;
    from = end;
  }
  return copied === 0 ? text : out + text.slice(copied);
};

/** schemes whose path may stay (content); any other keeps scheme://host[:port] only */
const PATH_SCHEMES = new Set(['http', 'https', 'ipfs', 'ipns', 'ar']);

/** a host named like a JSON-RPC node or a node provider (its path is where the key lives) */
const RPC_HOST_NAME =
  /rpc|node|alchemy|infura|quiknode|quicknode|ankr|chainstack|blastapi|getblock|nodereal|moralis|llama|publicnode|blockpi|tenderly|nownodes|pokt|gateway\.fm|onfinality|chainbase|covalent|nftscan/i;

/** an IPFS CID (v0 base58 `Qm…`, v1 base32 `b…`) or 0x hex: content, not a key */
const CONTENT_ID = /^(Qm[1-9A-HJ-NP-Za-km-z]{44}|b[a-z2-7]{50,}|0x[0-9a-fA-F]+)$/;
const KEY_CHARS = /^[A-Za-z0-9_-]+$/;

/**
 * A path segment that may be a provider key: 8 or more letters and digits
 * (both), `-` / `_`, and not a content id. The same rule as the key-like
 * parts of a configured URL (configuration/log-secrets.ts). It also drops
 * the path of a metadata URL with a segment like `collection1`: more is
 * dropped, never a key.
 */
const isKeyLike = (segment: string) =>
  segment.length >= 8 &&
  KEY_CHARS.test(segment) &&
  /\d/.test(segment) &&
  /[A-Za-z]/.test(segment) &&
  !CONTENT_ID.test(segment);

/**
 * One URL as it may be logged (see the module comment). `rpcHosts`: the
 * hosts (lower case, with and without port) of the configured service URLs.
 */
const safeUrl = (url: string, rpcHosts: ReadonlySet<string>): string => {
  const sep = url.indexOf('://');
  const scheme = url.slice(0, sep);
  let rest = url.slice(sep + 3);
  // user info ends at the LAST `@` (V4: `redis://:p/ss@w0rd@host`); a path
  // that holds an `@` loses what is before it: more is dropped, never less
  const at = rest.lastIndexOf('@');
  if (at >= 0) rest = rest.slice(at + 1);
  let authorityEnd = rest.length;
  for (let i = 0; i < rest.length; i++) {
    const c = rest.charCodeAt(i);
    if (c === 47 || c === 63 || c === 35) {
      authorityEnd = i;
      break;
    }
  }
  const authority = rest.slice(0, authorityEnd);
  const hostOnly = `${scheme}://${authority}`;
  if (!PATH_SCHEMES.has(scheme.toLowerCase())) return hostOnly;
  let pathEnd = rest.length;
  for (let i = authorityEnd; i < rest.length; i++) {
    const c = rest.charCodeAt(i);
    if (c === 63 || c === 35) {
      pathEnd = i;
      break;
    }
  }
  const path = rest.slice(authorityEnd, pathEnd);
  const lowerAuthority = authority.toLowerCase();
  const colon = lowerAuthority.lastIndexOf(':');
  const hostname = colon > 0 && !lowerAuthority.endsWith(']') ? lowerAuthority.slice(0, colon) : lowerAuthority;
  const web = scheme.toLowerCase().startsWith('http');
  if (
    path === '' ||
    (web && (rpcHosts.has(lowerAuthority) || rpcHosts.has(hostname) || RPC_HOST_NAME.test(hostname))) ||
    path.split('/').some(isKeyLike)
  ) {
    return hostOnly;
  }
  return `${hostOnly}${path}`;
};

/**
 * Every URL of `text` reduced as the log keeps it (module comment, V16).
 * The name is historical (it used to cut every URL to its host).
 */
export const urlsToHost = (text: string): string => {
  const hosts = secretState().rpcHosts;
  return mapUrls(text, (url) => safeUrl(url, hosts));
};

// ---------------------------------------------------------------- credentials

/**
 * A credential name, not preceded or followed by a letter or digit (so
 * `DB_PASSWORD` and `"privateKey"` count, `passwordHash` and `cacheKey` do
 * not). The bare words `key` and `token` only as a query parameter (below):
 * a Seaport item's `"token"` is a contract address. Literal alternatives
 * only: linear.
 */
const CREDENTIAL_NAME =
  /(?:(?<![A-Za-z0-9])|(?<=\\[nrt]))(?:(?:x[-_])?api[-_]?key|apikey|access[-_]?token|auth[-_]?token|refresh[-_]?token|id[-_]?token|session[-_]?(?:id|token)|client[-_]?secret|secret[-_]?key|secret|password|passwd|passphrase|private[-_]?key|mnemonic|seed[-_]?phrase|seed|proxy-authorization|authorization|set-cookie|cookie|jwt)(?![A-Za-z0-9])/gi;

const BACKSLASH = 92;
const isQuote = (c: number) => c === 34 || c === 39; // " '

/** the escape level of a quote preceded by `count` backslashes (0: a raw quote, 1: \", 2: \\\", …) */
const quoteLevel = (count: number): number =>
  count % 2 === 0 ? 0 : 1 + quoteLevel((count - 1) / 2);

/**
 * Where the value of a credential starting at `i` ends, and whether there is
 * one. After the name: an optional closing quote of a JSON key (any escape
 * level), blanks, `:` or `=`, blanks, an optional `[` and an optional opening
 * quote. A quoted value ends at its closing quote (same escape level; an
 * enclosing string's end also ends it); an unquoted one at the end of the
 * line (raw or JSON-escaped), a quote, `&`, `<`, `>` or a closing bracket.
 */
const credentialValue = (
  text: string,
  nameEnd: number,
): { start: number; end: number; replacement?: string } | undefined => {
  const n = text.length;
  let i = nameEnd;
  // closing quote of a key: \\\" … "
  let j = i;
  while (j < n && text.charCodeAt(j) === BACKSLASH) j++;
  // the key's closing quote as written (`"`, `\"`, `\\\"`): a JSON key (X10)
  let keyQuote: string | undefined;
  if (j < n && isQuote(text.charCodeAt(j))) {
    keyQuote = text.slice(i, j + 1);
    i = j + 1;
  }
  while (i < n && (text.charCodeAt(i) === 32 || text.charCodeAt(i) === 9)) i++;
  const sep = text.charCodeAt(i);
  if (sep !== 58 && sep !== 61) return undefined; // : =
  i++;
  while (i < n && (text.charCodeAt(i) === 32 || text.charCodeAt(i) === 9)) i++;
  // a JSON value that is not a string (X10): keep valid JSON valid
  if (keyQuote !== undefined && sep === 58 && keyQuote.endsWith('"')) {
    let q = i;
    while (q < n && text.charCodeAt(q) === BACKSLASH) q++;
    if (!(q < n && text.charCodeAt(q) === 34)) {
      const level = quoteLevel(keyQuote.length - 1);
      const end = jsonValueSpan(text, i, level);
      if (end <= i || JSON_LITERAL.test(text.slice(i, end))) return undefined;
      return { start: i, end, replacement: `${keyQuote}${REDACTED}${keyQuote}` };
    }
  }
  if (text.charCodeAt(i) === 91) i++; // [
  // opening quote
  let backslashes = 0;
  j = i;
  while (j < n && text.charCodeAt(j) === BACKSLASH) {
    j++;
    backslashes++;
  }
  if (j < n && isQuote(text.charCodeAt(j))) {
    const quote = text.charCodeAt(j);
    const level = quoteLevel(backslashes);
    const start = j + 1;
    let run = 0;
    for (let k = start; k < n; k++) {
      const c = text.charCodeAt(k);
      if (c === 10 || c === 13) return { start, end: k - run };
      if (c === BACKSLASH) {
        run++;
        continue;
      }
      if (c === quote && quoteLevel(run) <= level) return { start, end: k - run };
      // inside '…', a raw " ends the enclosing JSON string
      if (quote === 39 && c === 34 && run % 2 === 0) return { start, end: k - run };
      run = 0;
    }
    return { start, end: n };
  }
  const start = i;
  let k = start;
  for (; k < n; k++) {
    const c = text.charCodeAt(k);
    if (c === 10 || c === 13 || isQuote(c) || c === 38 || c === 60 || c === 62 || c === 41 || c === 93 || c === 125) break; // \n \r " ' & < > ) ] }
    if (c === BACKSLASH) {
      const next = text.charCodeAt(k + 1);
      // a JSON escape that ends the value: \" \n \r \t
      if (next === 34 || next === 110 || next === 114 || next === 116) break;
      k++; // \\ and others: part of the value
    }
  }
  return { start, end: Math.min(k, n) };
};

/** `null` / `true` / `false` as an unquoted JSON value: no secret, kept (X10) */
const JSON_LITERAL = /^(?:null|true|false)$/;

/**
 * Review 6, X10: the value of a JSON key (`"password":…` at any escape
 * level) that is not a string: a literal, a number, an object or an array.
 * `null` / `true` / `false` stay; anything else is replaced by a STRING
 * `"<redacted>"` quoted at the key's escape level, so valid JSON stays valid
 * JSON. A number or other bare token ends at `,` `}` `]`, whitespace or a
 * quote; an object / array at its matching bracket (brackets inside strings
 * of this level do not count) or where the enclosing string or line ends.
 */
const jsonValueSpan = (text: string, start: number, level: number): number => {
  const n = text.length;
  const open = text.charCodeAt(start);
  if (open !== 123 && open !== 91) {
    let k = start;
    for (; k < n; k++) {
      const c = text.charCodeAt(k);
      if (c === 44 || c === 125 || c === 93 || isSpace(c) || isQuote(c) || c === BACKSLASH) break;
    }
    return k;
  }
  let depth = 0;
  let inString = false;
  let run = 0;
  for (let k = start; k < n; k++) {
    const c = text.charCodeAt(k);
    if (c === 10 || c === 13) return k - run;
    if (c === BACKSLASH) {
      run++;
      continue;
    }
    if (c === 34) {
      const q = quoteLevel(run);
      if (q < level) return k - run; // the enclosing string ends
      if (q === level) inString = !inString;
    } else if (!inString && run === 0) {
      if (c === 123 || c === 91) depth++;
      else if (c === 125 || c === 93) {
        depth--;
        if (depth === 0) return k + 1;
      }
    }
    run = 0;
  }
  return n;
};

/** credential values (V4: the whole value, not its first word) */
const redactCredentials = (text: string): string => {
  let out = '';
  let copied = 0;
  CREDENTIAL_NAME.lastIndex = 0;
  for (let m = CREDENTIAL_NAME.exec(text); m; m = CREDENTIAL_NAME.exec(text)) {
    const nameEnd = m.index + m[0].length;
    if (m.index < copied) continue;
    const value = credentialValue(text, nameEnd);
    if (!value || value.end <= value.start) continue;
    if (text.slice(value.start, value.end) === REDACTED) continue;
    out += text.slice(copied, value.start) + (value.replacement ?? REDACTED);
    copied = value.end;
    CREDENTIAL_NAME.lastIndex = Math.max(CREDENTIAL_NAME.lastIndex, value.end);
  }
  return copied === 0 ? text : out + text.slice(copied);
};

/** `?key=…`, `&token=…`, `;secret=…` (a literal start: linear) */
const QUERY_SECRET = /([?&;](?:key|token|secret|pwd|auth))=([^\s&"',;)}\]\\<]+)/gi;
/** a JWT: three base64url parts, the first a JSON object (`eyJ`); starts only where a part can not continue */
const JWT = /(?:(?<![A-Za-z0-9_-])|(?<=\\[nrt]))eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g;
/** `Bearer <token>` anywhere */
const BEARER = /(?:\b|(?<=\\[nrt]))Bearer[ \t]+[A-Za-z0-9._~+/=-]+/g;

/** the first `"` at or after `from` (before the backslashes that escape it), else the end */
const stringEndAfter = (text: string, from: number): number => {
  for (let k = from; k < text.length; k++) {
    const c = text.charCodeAt(k);
    if (c === 34) {
      let b = k;
      while (b > from && text.charCodeAt(b - 1) === BACKSLASH) b--;
      return b;
    }
  }
  return text.length;
};

/** PEM private-key blocks, header to footer (indexOf scan: linear) */
const redactPem = (text: string): string => {
  let out = '';
  let copied = 0;
  let from = 0;
  for (;;) {
    const begin = text.indexOf('-----BEGIN ', from);
    if (begin < 0) break;
    const headerEnd = text.indexOf('-----', begin + 11);
    if (headerEnd < 0) break;
    from = headerEnd + 5;
    if (headerEnd - begin > 80 || !text.slice(begin, headerEnd).includes('PRIVATE KEY')) continue;
    // up to the footer, or the end of the enclosing string (before the
    // escape of its closing quote) when that comes first: a footer of
    // another string does not count, and a JSON line stays valid (X10).
    // A PEM body (base64) holds no quote.
    const stringEnd = stringEndAfter(text, from);
    const footer = text.indexOf('-----END ', from);
    const end = footer >= 0 && footer < stringEnd ? footer : stringEnd;
    out += text.slice(copied, from) + REDACTED;
    copied = end;
    from = end + 1;
  }
  return copied === 0 ? text : out + text.slice(copied);
};

const redactTokens = (text: string): string =>
  redactPem(text)
    .replace(QUERY_SECRET, (_whole, name: string) => `${name}=${REDACTED}`)
    .replace(JWT, REDACTED)
    .replace(BEARER, `Bearer ${REDACTED}`);

// -------------------------------------------------------------- secret values

type SecretState = { at: number; values: string[]; rpcHosts: Set<string> };
let secretCache: SecretState | undefined;
const SECRET_REFRESH_MS = 5_000;
let secretSource: () => string[] = loadedSecretValues;
let warnedLoadFailure = false;

/** `f(v)`, or undefined when it throws (encodeURIComponent on a lone surrogate) */
const attempt = (f: (v: string) => string, v: string): string | undefined => {
  try {
    return f(v);
  } catch {
    return undefined;
  }
};

const jsonEscaped = (v: string) => JSON.stringify(v).slice(1, -1);
/** how pino writes a short string: only `"` and `\\` escaped (lone surrogates and non-ASCII as they are) */
const quoteEscaped = (v: string) => v.replace(/["\\]/g, '\\$&');

/**
 * The forms a secret takes in a line: as it is, escaped once and twice (a
 * JSON text logged as a string) the way JSON.stringify and the way pino
 * escape, URL-encoded (and that escaped once).
 */
export const secretForms = (v: string): string[] => {
  const forms = new Set<string>([v]);
  for (const once of [jsonEscaped(v), quoteEscaped(v)]) {
    forms.add(once);
    forms.add(jsonEscaped(once));
    forms.add(quoteEscaped(once));
  }
  const encoded = attempt(encodeURIComponent, v);
  if (encoded !== undefined) {
    forms.add(encoded);
    forms.add(jsonEscaped(encoded));
  }
  return [...forms].filter((f) => f.length > 0);
};

const buildSecretState = (values: string[], now: number): SecretState => {
  const variants = new Set<string>();
  const rpcHosts = new Set<string>();
  for (const v of values) {
    for (const form of secretForms(v)) variants.add(form);
    // a configured service URL: its host's paths are never logged
    if (v.includes('://') && v.length < 4096) {
      try {
        const url = new URL(v);
        if (url.host) {
          rpcHosts.add(url.host.toLowerCase());
          rpcHosts.add(url.hostname.toLowerCase());
        }
      } catch {
        // not a URL
      }
    }
  }
  return {
    at: now,
    values: [...variants].sort((a, b) => b.length - a.length),
    rpcHosts,
  };
};

/**
 * The loaded secret values (refreshed now and then: auth secrets may come
 * from files after the first line). Review 6, X1: a source that throws is
 * never cached as an empty list. The last good list stays and the next
 * line retries; with no good list yet the line is redacted without the
 * values (structural redaction only) and the failure is reported once on
 * stderr. The boot self-test (redaction-self-test.ts) refuses a production
 * process whose source throws.
 */
const secretState = (): SecretState => {
  const now = Date.now();
  if (secretCache && now - secretCache.at <= SECRET_REFRESH_MS) return secretCache;
  let values: string[];
  try {
    values = secretSource();
  } catch (error) {
    if (!warnedLoadFailure) {
      warnedLoadFailure = true;
      process.stderr.write(
        `!! log redaction: the secret list could not be loaded (${String((error as Error)?.name ?? 'error')}); ` +
          `${secretCache ? 'keeping the last loaded list' : 'secret values are NOT redacted until it loads'}\n`,
      );
    }
    return secretCache ?? { at: 0, values: [], rpcHosts: new Set() };
  }
  secretCache = buildSecretState(values, now);
  return secretCache;
};

/**
 * The redactor's own secret source, loaded now (for the boot self-test):
 * the values, or the NAME of the error it throws (never its text).
 */
export const loadSecretSourceNow = (): { values: string[] } | { failed: string } => {
  try {
    const values = secretSource();
    secretCache = buildSecretState(values, Date.now());
    return { values };
  } catch (e) {
    return { failed: String((e as { name?: unknown })?.name ?? 'error') };
  }
};

/** Tests: use these secret values instead of the environment's. */
export const setSecretSourceForTests = (source?: () => string[]) => {
  secretSource = source ?? loadedSecretValues;
  secretCache = undefined;
  warnedLoadFailure = false;
};

/**
 * The span [start, end) of the JSON escape sequence (`\\x`, `\\uXXXX`) that
 * contains `pos`, if any. One that does starts at most 5 characters back;
 * the scan starts at the beginning of the backslash run there (a run's first
 * backslash starts an escape), looking back at most 64 backslashes (a
 * longer run is taken to start at that point: bounded, linear overall).
 */
const escapeAt = (text: string, pos: number): [number, number] | undefined => {
  let q = Math.max(0, pos - 5);
  for (let back = 0; q > 0 && back < 64 && text.charCodeAt(q - 1) === BACKSLASH; back++) q--;
  while (q <= pos) {
    if (text.charCodeAt(q) !== BACKSLASH) {
      q++;
      continue;
    }
    const end = text.charCodeAt(q + 1) === 117 ? q + 6 : q + 2; // \uXXXX or \x
    if (pos < end) return [q, Math.min(end, text.length)];
    q = end;
  }
  return undefined;
};

/**
 * Every occurrence of `secret` replaced by REDACTED. An occurrence that
 * begins or ends inside a JSON escape sequence (`\n` + a secret starting
 * with `n`, a secret ending in `\`) is widened to the whole escape, so that
 * valid JSON stays valid JSON (X10). Linear in the text per secret.
 */
const replaceSecret = (text: string, secret: string): string => {
  let at = text.indexOf(secret);
  if (at < 0) return text;
  let out = '';
  let copied = 0;
  while (at >= 0) {
    let start = at;
    let end = at + secret.length;
    const before = escapeAt(text, start);
    if (before && before[0] < start) start = before[0];
    const after = escapeAt(text, end - 1);
    if (after && after[1] > end) end = after[1];
    if (start < copied) start = copied;
    out += text.slice(copied, start) + REDACTED;
    copied = end;
    at = text.indexOf(secret, end);
  }
  return out + text.slice(copied);
};

/**
 * The loaded values replaced by REDACTED. `urls`: also the values that are
 * URLs (the first pass leaves them to the URL step, which keeps their host
 * for the operator; the last pass takes whatever is left).
 */
const redactSecrets = (text: string, urls = true): string => {
  let out = text;
  for (const secret of secretState().values) {
    if (!urls && secret.includes('://')) continue;
    if (out.includes(secret)) out = replaceSecret(out, secret);
  }
  return out;
};

// ------------------------------------------------------------------- clipping

/** where a cut text's last token starts (it may be the head of a secret, a JWT, a key) */
const TOKEN_BREAK = new Set([...' \t\n\r"\'`,;&<>()[]{}'].map((ch) => ch.charCodeAt(0)));

/**
 * The length of the longest proper prefix of `secret` (≥ 4 characters) that
 * `head` ends with: Knuth-Morris-Pratt over `secret` and the last
 * `secret.length` characters of `head` (linear; was quadratic in the
 * secret's length).
 */
const secretPrefixAtEnd = (head: string, secret: string): number => {
  const m = secret.length;
  if (m < 5) return 0;
  const fail = new Int32Array(m);
  for (let i = 1, k = 0; i < m; i++) {
    while (k > 0 && secret.charCodeAt(i) !== secret.charCodeAt(k)) k = fail[k - 1];
    if (secret.charCodeAt(i) === secret.charCodeAt(k)) k++;
    fail[i] = k;
  }
  let k = 0;
  for (let i = Math.max(0, head.length - (m - 1)); i < head.length; i++) {
    const c = head.charCodeAt(i);
    while (k > 0 && (k === m || c !== secret.charCodeAt(k))) k = fail[k - 1];
    if (c === secret.charCodeAt(k)) k++;
  }
  return k >= 4 && k < m ? k : 0;
};

/**
 * `text` cut to at most `max` characters (and a marker). The cut drops the
 * token it falls into (up to 4 KB back) and any tail that is the beginning
 * of a loaded secret, so that a clipped text never ends in half a key.
 */
export const clip = (text: string, max: number): string => {
  if (text.length <= max) return text;
  let head = text.slice(0, max);
  for (let i = head.length - 1, stop = Math.max(0, head.length - 4096); i >= stop; i--) {
    if (TOKEN_BREAK.has(head.charCodeAt(i))) {
      head = head.slice(0, i + 1);
      break;
    }
  }
  for (const secret of secretState().values) {
    const k = secretPrefixAtEnd(head, secret);
    if (k > 0) head = head.slice(0, head.length - k);
  }
  return `${head}…[${text.length - head.length} characters cut]`;
};

// ----------------------------------------------------------------- redaction

/** the redaction of a text, without clipping (linear; tests time it up to 2 MB) */
export const redactUnclipped = (text: string): string =>
  // the loaded values first (before a credential / token step cuts one in
  // half and leaves the rest, X1/X10; configured URLs are left to the URL
  // step), and every value again last
  redactSecrets(urlsToHost(redactTokens(redactCredentials(redactSecrets(text, false)))));

/** A text as it may be logged: clipped to MAX_LOG_LINE, redacted. Idempotent. */
export const redactText = (text: string): string => redactUnclipped(clip(text, MAX_LOG_LINE));

/**
 * The final serialized log line (JSON or pino-pretty input), redacted as
 * text: the one redaction of a line. URLs stop at quotes and backslashes and
 * a credential value at its closing quote (at its escape level), and the
 * replacements contain neither, so a JSON line stays valid JSON. A line over
 * MAX_LOG_LINE becomes a JSON line with its level, time and redacted head.
 */
export const redactLine = (line: string): string => {
  if (line.length <= MAX_LOG_LINE) return redactUnclipped(line);
  const level = /^\{"level":(\d{1,3})/.exec(line)?.[1];
  const time = /"time":(\d{1,16})/.exec(line.slice(0, 256))?.[1];
  return `${JSON.stringify({
    level: Number(level ?? 40),
    time: Number(time ?? Date.now()),
    msg: `log line of ${line.length} characters cut to its head`,
    head: redactUnclipped(clip(line, LINE_HEAD)),
  })}\n`;
};

// ------------------------------------------------------------ structured values

/** keys whose value is never logged */
const SECRET_KEY = /^(authorization|proxy-authorization|cookie|set-cookie|x-api-key|api[-_]?key|apikey|password|passwd|secret|client[-_]?secret|private[-_]?key|mnemonic|seed|access[-_]?token|refresh[-_]?token|jwt)$/i;

const MAX_DEPTH = 8;
const MAX_KEYS = 200;

/**
 * A value shaped for the logger, NOT redacted as text (the sink does that,
 * once per line): strings clipped to MAX_LOG_STRING, keys to MAX_LOG_KEY,
 * Error objects turned into plain objects (name, message, stack, own fields,
 * `cause`), credential-named fields masked, depth, keys per object and
 * total size capped.
 *
 * Review 6, X10: EVERY object is walked, not only plain ones: a class
 * instance (a Sequelize model, a DTO, an Error with extra fields) is what
 * pino would serialize, so it is shaped the same way. An own `toJSON` /
 * inherited one is honoured (a Sequelize model gives its dataValues, a Date
 * its ISO text) when it does not throw; a Map becomes an object of its
 * entries, a Set an array; other objects their enumerable own properties
 * (a getter that throws gives `[unreadable]`).
 */
export const prepareForLog = (value: unknown): unknown =>
  shapeValue(value, 0, new WeakSet(), (s) => clip(s, MAX_LOG_STRING), { nodes: 0 });

/**
 * A value as it may be logged by a path that does not end in the redacting
 * sink (the console logger before the app exists): {@link prepareForLog}
 * with every string redacted.
 */
export const redactForLog = (value: unknown): unknown =>
  shapeValue(value, 0, new WeakSet(), (s) => redactText(clip(s, MAX_LOG_STRING)), { nodes: 0 });

/** an Error of this or another realm */
export const isError = (value: unknown): value is Error =>
  value instanceof Error || Object.prototype.toString.call(value) === '[object Error]';

const shapeKey = (key: string) => clip(key, MAX_LOG_KEY);

/** values a log call shapes in total (objects, arrays, entries); then `[…]` */
const MAX_NODES = 2_000;
type Budget = { nodes: number };

/** `object[key]`, or a marker when reading it throws (a getter, a Proxy) */
const read = (object: object, key: string): unknown => {
  try {
    return (object as Record<string, unknown>)[key];
  } catch {
    return '[unreadable]';
  }
};

const ownKeys = (object: object): string[] => {
  try {
    return Object.keys(object).slice(0, MAX_KEYS);
  } catch {
    return [];
  }
};

/** the masked or shaped field `key` of an object */
const shapeField = (
  key: string,
  v: unknown,
  depth: number,
  seen: WeakSet<object>,
  text: (s: string) => string,
  budget: Budget,
): unknown =>
  SECRET_KEY.test(key) && v !== undefined && v !== null && v !== ''
    ? REDACTED
    : shapeValue(v, depth + 1, seen, text, budget);

/** what `toJSON` gives (undefined when there is none, it throws or returns the object itself) */
const viaToJson = (value: object): { value: unknown } | undefined => {
  let toJSON: unknown;
  try {
    toJSON = (value as { toJSON?: unknown }).toJSON;
  } catch {
    return undefined;
  }
  if (typeof toJSON !== 'function') return undefined;
  try {
    const result = toJSON.call(value);
    return result === value ? undefined : { value: result };
  } catch {
    return undefined;
  }
};

const isStream = (value: object): boolean => {
  try {
    return typeof (value as { pipe?: unknown }).pipe === 'function' && typeof (value as { on?: unknown }).on === 'function';
  } catch {
    return false;
  }
};

const shapeValue = (
  value: unknown,
  depth: number,
  seen: WeakSet<object>,
  text: (s: string) => string,
  budget: Budget,
): unknown => {
  if (typeof value === 'string') return text(value);
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'function') return `[function ${text(value.name || 'anonymous')}]`;
  if (typeof value === 'symbol') return text(value.toString());
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return '[Circular]';
  if (depth > MAX_DEPTH || ++budget.nodes > MAX_NODES) return '[…]';
  seen.add(value);
  if (isError(value)) {
    const out: Record<string, unknown> = {
      type: value.constructor?.name ?? 'Error',
      name: value.name,
      message: text(String(value.message ?? '')),
    };
    if (value.stack) out.stack = text(String(value.stack));
    for (const key of ownKeys(value)) {
      if (key === 'stack' || key === 'message') continue;
      out[shapeKey(key)] = shapeField(key, read(value, key), depth, seen, text, budget);
    }
    const cause = (value as Error & { cause?: unknown }).cause;
    if (cause !== undefined && !('cause' in out)) {
      out.cause = shapeValue(cause, depth + 1, seen, text, budget);
    }
    return out;
  }
  if (Array.isArray(value)) {
    return value.slice(0, MAX_KEYS).map((item) => shapeValue(item, depth + 1, seen, text, budget));
  }
  if (value instanceof Map) {
    const out: Record<string, unknown> = {};
    let count = 0;
    for (const [k, v] of value) {
      if (count++ >= MAX_KEYS) break;
      const key = typeof k === 'string' ? k : String(shapeValue(k, depth + 1, seen, text, budget));
      out[shapeKey(key)] = shapeField(key, v, depth, seen, text, budget);
    }
    return out;
  }
  if (value instanceof Set) {
    return [...value].slice(0, MAX_KEYS).map((item) => shapeValue(item, depth + 1, seen, text, budget));
  }
  // HTTP requests / responses and streams go to pino's own serializers
  // (pino-http's req / res: method, url, status; the sink redacts the line)
  if (value instanceof IncomingMessage || value instanceof ServerResponse || isStream(value)) return value;
  if (ArrayBuffer.isView(value)) return `[${value.constructor?.name ?? 'binary'} ${value.byteLength} bytes]`;
  // a class instance with toJSON (Sequelize model, Date, …): what pino would print
  const json = viaToJson(value);
  if (json) return shapeValue(json.value, depth + 1, seen, text, budget);
  const out: Record<string, unknown> = {};
  for (const key of ownKeys(value)) {
    out[shapeKey(key)] = shapeField(key, read(value, key), depth, seen, text, budget);
  }
  return out;
};
