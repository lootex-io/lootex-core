/**
 * B1 (review 4): every answer of the API, in every scenario, of any status
 * (success bodies too), is checked for disclosed internals. `POST
 * orders/certification` answered 200 with a raw Postgres error (SQL text) in
 * `result.debug` and no error-path test looked at it: the guard therefore
 * sits on the HTTP layer of the whole suite, not in one scenario.
 *
 * How it is wired (nothing to do in a scenario):
 *   - `installResponseGuard()` wraps `globalThis.fetch` once per test worker.
 *     The SDK's API client (apps/client/src/sdk/api/request.ts), the
 *     harness and the scenarios' own `fetch(...)` calls all use it, so a
 *     scenario can not step around it. It is installed by the vitest
 *     setup file (helpers/response-guard.setup.ts) and again, idempotently,
 *     by helpers/harness.ts.
 *   - each violation fails the test that made the request (afterEach in
 *     the setup file) and is appended to a file the global setup names
 *     (E2E_RESPONSE_GUARD_FILE); the global teardown fails the run when the
 *     file is not empty (a request made in beforeAll / afterAll is caught
 *     there).
 *   - scenario 23 refuses other HTTP clients (axios, node:http, undici,
 *     curl) in e2e/tests and e2e/helpers.
 *
 * Only answers of the API (E2E_API_URL / NEXT_PUBLIC_LOOTEX_API_BASE_URL)
 * are checked; the frontend's HTML and the anvil / rpc-proxy answers are not
 * the API's.
 */
import fs from 'node:fs';

export type ResponseViolation = {
  test?: string;
  method: string;
  url: string;
  status: number;
  problem: string;
  excerpt: string;
};

// ---------------------------------------------------------------------------
// What an answer must not contain
// ---------------------------------------------------------------------------

/** Tables of db/migrations (information_schema of the e2e database). */
const TABLES = [
  'asset',
  'asset_as_eth_account',
  'asset_extra',
  'asset_traits',
  'blockchain',
  'collection_trading_data',
  'collections',
  'contract',
  'currency',
  'goose_db_version',
  'poller_dead_letter',
  'poller_progress',
  'poller_progress_project',
  'poller_range_read',
  'seaport_order',
  'seaport_order_asset',
  'seaport_order_history',
  'trading_record_log',
  'user_accounts',
  'user_wallets',
];
const TABLE = new RegExp(`(^|[^A-Za-z0-9_])"?(${TABLES.join('|')})"?([^A-Za-z0-9_]|$)`);

/** An SQL statement shape (keywords the way Sequelize and our raw SQL write them). */
const SQL_STATEMENT =
  /\b(SELECT\b[\s\S]{0,400}?\bFROM|INSERT\s+INTO|UPDATE\s+"?\w+"?\s+SET|DELETE\s+FROM|WHERE\s+"?\w+"?\.?"?\w*"?\s*(=|IN\b|IS\b|LIKE\b|<|>)|ORDER\s+BY|GROUP\s+BY|(INNER|LEFT|RIGHT)\s+(OUTER\s+)?JOIN)\b|\bselect\s[\s\S]{0,400}?\sfrom\s|\binsert\s+into\s|\bdelete\s+from\s/;

/** Postgres / Sequelize error codes and texts. */
const POSTGRES_ERROR =
  /invalid input syntax|invalid input value for enum|\bSQLSTATE\b|\b(22P02|42P01|42703|42601|23505|23503|23502|22003|22001|42883|40001|57014)\b|relation "|column "[^"]*" (does not exist|of relation)|syntax error at or near|violates [a-z ]*constraint|duplicate key value|operator does not exist|value too long for type|out of range for type|Sequelize[A-Z]\w*Error|\bSequelizeDatabaseError\b|could not serialize access|canceling statement due to/;

/** A stack frame or a source location of the deployment. */
const STACK_FRAME =
  /(^|\\n|\n)\s*at\s+(async\s+)?[\w$.<>[\] ]*\s?\(?(\/|file:|node:|[A-Za-z]:\\)[^\s)]*:\d+(:\d+)?\)?|\bat\s+(async\s+)?[\w$.<>]+\s+\([^()]*:\d+:\d+\)|\/(app|usr\/src|home)\/[^\s"']*\.(ts|js|mjs|cjs)(:\d+)?|node_modules\/[^\s"']*\.(ts|js|mjs|cjs):\d+/;

/** ethers v5's error dump and viem's error text. */
const LIBRARY_DUMP =
  /\b(requestBody|serverError|requestMethod)=|\bcode=[A-Z_]{3,}\b|\bversion=(providers|abi|logger|address|bytes)\/\d|Request Arguments:|Docs: https:\/\/viem\.sh|Version: viem@|missing revert data in call exception|could not detect network/;

/** JavaScript runtime errors of ours. */
const RUNTIME_ERROR =
  /Cannot (read|set) propert(y|ies) of|Cannot destructure property|is not a function\b|is not defined\b|is not iterable\b|Maximum call stack size/;

/** Hosts of the e2e stack and the fake keyed node: never in an answer. */
const INTERNAL_HOST =
  /^(rpc-proxy|anvil|postgres|redis|backend-api|backend-build|event-poller(-nft-transfer)?|migrate|frontend|rpc\.example|metadata\.internal|169\.254\.\d+\.\d+|10\.\d+\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+|192\.168\.\d+\.\d+|[^.]+\.internal|[^.]+\.local)$/i;
/** the fake node's key and anything that looks like a credential parameter */
const SECRET_TEXT = /E2EKEY|[?&;](api[-_]?key|apikey|key|token|access[-_]?token|secret|password|auth)=/i;

/**
 * Fields that may carry a URL in a success answer: media and links that come
 * from token metadata or a collection's profile (images, IPFS / Arweave
 * gateway URLs, token URIs, the collection's website and social links,
 * explorer links). Matched against the name of the property the URL is the
 * value of (or an element of): a name that IS one of these words or ENDS in
 * one of them in camelCase (`assetImageUrl`, `collectionLogoImageUrl`,
 * `assetTokenUri`, `externalLink`). A URL anywhere else — a `message`, an
 * `error`, a `detail`, a `description`, any other free text — is a
 * violation. Even in these fields the host must not be one of the stack's
 * ({@link INTERNAL_HOST}) and the URL must not carry user info or a key
 * parameter.
 */
const URL_FIELD =
  /^(image|images|thumbnail|animation|logo|banner|avatar|icon|website|homepage|twitter|discord|telegram|instagram|medium|github|uri|url|link|external_url|image_url|animation_url|token_uri)$|(Image|Images|ImageUrl|Url|URL|Uri|URI|Link|Website|Logo|Banner|Avatar|Icon|Thumbnail|Twitter|Discord|Telegram|Instagram)$/;
/** URL schemes those fields may use */
const URL_FIELD_SCHEME = /^(https?|ipfs|ar)$/i;
/** fields that never carry anything but an error */
const ERROR_FIELD = /^(debug|stack|stackTrace|exception|sql)$/i;
/** fields that are an error when they hold an error-shaped object */
const ERRORISH_FIELD = /^(error|errors|err|original|parent|cause|errorObject|innerError|reason|failure)$/i;

const URL_IN_TEXT = /\b([a-z][a-z0-9+.-]*):\/\/([^\s"'<>\\`]+)/gi;

const frontendOrigin = (() => {
  try {
    return new URL(process.env.E2E_FRONTEND_URL ?? '').origin;
  } catch {
    return '';
  }
})();

/** what is wrong with one URL found at `key` (undefined: fine) */
const urlProblem = (raw: string, key: string | undefined): string | undefined => {
  const match = /^([a-z][a-z0-9+.-]*):\/\/([^/?#]*)/i.exec(raw);
  if (!match) return undefined;
  const [, scheme, authority] = match;
  const host = authority.replace(/^.*@/, '').replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
  if (authority.includes('@')) return `a URL with user info (${scheme}://…@)`;
  if (INTERNAL_HOST.test(host)) return `a URL of the stack's own host "${host}"`;
  if (SECRET_TEXT.test(raw)) return 'a URL with a key / token parameter';
  // the EIP-4361 sign-in message names the frontend (auth challenge)
  if (key === 'challenge' && frontendOrigin && raw.startsWith(frontendOrigin)) return undefined;
  if (key !== undefined && URL_FIELD.test(key) && URL_FIELD_SCHEME.test(scheme)) {
    return undefined;
  }
  return `a URL in "${key ?? '(text)'}" (${scheme}://${host}), which is not a media / link field`;
};

const isErrorShaped = (value: unknown): boolean => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value as object);
  return (
    keys.includes('stack') ||
    keys.includes('sql') ||
    keys.includes('original') ||
    keys.includes('parent') ||
    keys.includes('reason') && keys.includes('code') ||
    (keys.includes('name') && keys.includes('message')) ||
    (keys.includes('code') && keys.includes('message') && keys.length <= 4 && !keys.includes('statusCode'))
  );
};

const excerptAround = (text: string, index: number) =>
  text.slice(Math.max(0, index - 80), index + 160).replace(/\s+/g, ' ');

const textProblems = (text: string): [string, number][] => {
  const found: [string, number][] = [];
  const sql = SQL_STATEMENT.exec(text);
  if (sql) {
    const near = text.slice(Math.max(0, sql.index - 300), sql.index + 600);
    if (TABLE.test(near)) found.push(['SQL text naming a table', sql.index]);
  }
  for (const [label, pattern] of [
    ['a Postgres error', POSTGRES_ERROR],
    ['a stack frame or source path', STACK_FRAME],
    ['an ethers / viem error dump', LIBRARY_DUMP],
    ['a JavaScript runtime error', RUNTIME_ERROR],
  ] as const) {
    const m = pattern.exec(text);
    if (m) found.push([label, m.index]);
  }
  const secret = /E2EKEY\w*/i.exec(text);
  if (secret) found.push(['the RPC key of the fake node', secret.index]);
  return found;
};

/**
 * Everything wrong with one answer of the API (empty: fine). Pure; used by
 * the fetch hook and by scenario 23's self-test.
 */
export const answerProblems = (text: string, contentType = 'application/json'): string[] => {
  const problems: string[] = [];
  const add = (problem: string, index: number) =>
    problems.push(`${problem}: …${excerptAround(text, index)}…`);
  for (const [label, index] of textProblems(text)) add(label, index);

  let json: unknown;
  let parsed = false;
  if (/json/i.test(contentType) || /^\s*[[{"]/.test(text)) {
    try {
      json = JSON.parse(text);
      parsed = true;
    } catch {
      // not JSON: checked as text below
    }
  }
  if (!parsed) {
    for (const m of text.matchAll(URL_IN_TEXT)) {
      const problem = urlProblem(m[0], undefined);
      if (problem) add(problem, m.index ?? 0);
    }
    return problems;
  }

  const walk = (value: unknown, key: string | undefined, path: string, depth: number) => {
    if (depth > 40) return;
    if (typeof value === 'string') {
      for (const m of value.matchAll(URL_IN_TEXT)) {
        const problem = urlProblem(m[0], key);
        if (problem) problems.push(`${path}: ${problem}: ${value.slice(0, 200)}`);
      }
      return;
    }
    if (Array.isArray(value)) {
      value.forEach((item, i) => walk(item, key, `${path}[${i}]`, depth + 1));
      return;
    }
    if (!value || typeof value !== 'object') return;
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const at = path ? `${path}.${k}` : k;
      if (ERROR_FIELD.test(k) && v !== null && v !== undefined && v !== '' && v !== false) {
        problems.push(`${at}: a "${k}" field carries ${JSON.stringify(v).slice(0, 200)}`);
      } else if (ERRORISH_FIELD.test(k) && (isErrorShaped(v) || (Array.isArray(v) && v.some(isErrorShaped)))) {
        problems.push(`${at}: an error object: ${JSON.stringify(v).slice(0, 200)}`);
      } else if (k !== 'error' && k !== 'errors' && isErrorShaped(v) && /(err|exception|fail|reason)/i.test(k)) {
        problems.push(`${at}: an error object: ${JSON.stringify(v).slice(0, 200)}`);
      }
      walk(v, k, at, depth + 1);
    }
  };
  walk(json, undefined, '', 0);
  return problems;
};

// ---------------------------------------------------------------------------
// The fetch hook
// ---------------------------------------------------------------------------

const apiBase = () =>
  (process.env.E2E_API_URL ?? process.env.NEXT_PUBLIC_LOOTEX_API_BASE_URL ?? '').replace(/\/+$/, '');

const isApiUrl = (url: string) => {
  const base = apiBase();
  if (!base) return false;
  if (url === base || url.startsWith(`${base}/`) || url.startsWith(`${base}?`)) return true;
  // the same API reached as 127.0.0.1 / localhost
  try {
    const a = new URL(url);
    const b = new URL(base);
    const local = (h: string) => (h === 'localhost' || h === '127.0.0.1' ? 'local' : h);
    return a.port === b.port && local(a.hostname) === local(b.hostname) && a.pathname.startsWith(b.pathname);
  } catch {
    return false;
  }
};

const HOOKED = Symbol.for('lootex.e2e.responseGuard');
const pending: ResponseViolation[] = [];

// Runner-neutral (W5: Playwright loads harness.ts as CommonJS and can not
// import vitest): the vitest setup file tells this module how to name the
// running test.
let testName: () => string | undefined = () => undefined;
export const setTestNameProvider = (provider: () => string | undefined) => {
  testName = provider;
};

const currentTest = (): string | undefined => {
  try {
    return testName();
  } catch {
    return undefined;
  }
};

const record = (violation: ResponseViolation) => {
  pending.push(violation);
  const file = process.env.E2E_RESPONSE_GUARD_FILE;
  if (file) {
    try {
      fs.appendFileSync(file, `${JSON.stringify(violation)}\n`);
    } catch {
      // the per-test check still fails the test
    }
  }
};

/** Checks one answer of the API; records what is wrong. */
export const inspectAnswer = async (method: string, url: string, response: Response) => {
  let text: string;
  try {
    text = await response.clone().text();
  } catch (error) {
    // a body that can not be read twice (an aborted stream): the caller
    // reads it; nothing to check
    return;
  }
  const safeUrl = url.replace(/([?&](signature|message)=)[^&]*/gi, '$1…');
  for (const problem of answerProblems(text, response.headers.get('content-type') ?? '')) {
    record({
      test: currentTest(),
      method,
      url: safeUrl,
      status: response.status,
      problem,
      excerpt: text.slice(0, 300),
    });
  }
  // header values: an error answer's headers carry nothing but our own
  response.headers.forEach((value, name) => {
    // the cookie, and the CORS echo of the caller's own (allowed) origin
    if (/^(set-cookie|access-control-allow-origin|vary)$/i.test(name)) return;
    for (const m of value.matchAll(URL_IN_TEXT)) {
      const problem = urlProblem(m[0], undefined);
      if (problem) {
        record({ test: currentTest(), method, url: safeUrl, status: response.status, problem: `header ${name}: ${problem}`, excerpt: value.slice(0, 200) });
      }
    }
  });
};

/** Wraps globalThis.fetch (once per worker) so that every API answer is inspected. */
export const installResponseGuard = () => {
  const g = globalThis as typeof globalThis & { [HOOKED]?: true };
  if (g[HOOKED]) return;
  const original = globalThis.fetch.bind(globalThis);
  const guarded = async (input: RequestInfo | URL, init?: RequestInit) => {
    const response = await original(input as RequestInfo, init);
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url;
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    if (isApiUrl(url)) await inspectAnswer(method, url, response);
    return response;
  };
  Object.defineProperty(guarded, 'name', { value: 'fetch' });
  globalThis.fetch = guarded as typeof fetch;
  g[HOOKED] = true;
};

/** Is the fetch of this worker the guarded one? (scenario 23 asserts it) */
export const responseGuardInstalled = () =>
  Boolean((globalThis as typeof globalThis & { [HOOKED]?: true })[HOOKED]);

/** The violations recorded in this worker since the last call. */
export const takeViolations = (): ResponseViolation[] => pending.splice(0, pending.length);

export const formatViolations = (violations: ResponseViolation[]) =>
  violations
    .map(
      (v) =>
        `${v.test ?? '(outside a test)'}: ${v.method} ${v.url} -> ${v.status}: ${v.problem}`,
    )
    .join('\n');
