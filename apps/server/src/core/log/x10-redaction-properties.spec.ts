/**
 * Review 6 (X1 + X10 class: fail-closed secret handling), property tests
 * with fast-check (already a dev dependency), fixed seeds:
 *
 *   1. every configured secret — with `%`, `,`, quotes, backslashes,
 *      unicode (lone surrogates too), URL-reserved characters, newlines,
 *      very long values — loaded the way a process loads it
 *      (configuration/log-secrets.ts) is absent from what every log path
 *      writes for a corpus of log shapes (text, URL user info raw and
 *      encoded, JSON lines, JSON in JSON, the real pino path with class
 *      instances and Errors, the console path, a clipped string);
 *   2. redacting a valid JSON line yields a valid JSON line, whatever its
 *      keys (credential names included) and values (null, numbers, objects,
 *      nested JSON text, escapes next to secrets).
 */
import * as fc from 'fast-check';
import pinoHttp from 'pino-http';
import { secretValuesOf } from '@/configuration/log-secrets';
import {
  MAX_LOG_STRING,
  prepareForLog,
  redactForLog,
  redactLine,
  redactText,
  setSecretSourceForTests,
} from './redact';
import { loggerParams } from './pino-options';
import { redactedErrorText } from './process-logging';

// @types/jest is not installed in this workspace; declare the globals used here.
declare const describe: any, it: any, expect: any, afterEach: any;

afterEach(() => setSecretSourceForTests());

const NASTY = [
  '%', '%2', '%zz', '%41', ',', '"', "'", '\\', '\\"', '\\n', '\n', '\t', ' ', 'é', '漢', '😀', '\uD800', '\uDFFF',
  '/', '?', '#', '@', ':', '&', '=', '+', ';', '[', ']', '{', '}', '<', '>', '`', '$', 'n', 'u', '0', 'a', 'Z',
];

/**
 * a secret of at least MIN_SECRET_LENGTH (8): contains the marker `Kq9Wv8`
 * (in no corpus text), starts and ends with a letter (a shorter secret is
 * not redacted; the boot self-test reports it)
 */
const secretArb = fc
  .tuple(
    fc.array(fc.constantFrom(...NASTY), { maxLength: 12 }),
    fc.array(fc.constantFrom(...NASTY), { maxLength: 12 }),
    fc.oneof({ weight: 9, arbitrary: fc.constant(0) }, { weight: 1, arbitrary: fc.integer({ min: 1, max: 3000 }) }),
  )
  .map(([a, b, long]) => `s${a.join('')}Kq9Wv8${'x7'.repeat(long)}${b.join('')}e`);

/**
 * The variable a secret sits in, and the value as configured. A key in a URL
 * path is one segment by definition: there it holds no `/`, `?`, `#`, nor
 * (in a URL list) `,` — those would make it a different URL, not a key.
 */
const inPath = (s: string) => s.replace(/[/?#,]/g, 'x');
const configArb = fc.constantFrom(
  (s: string) => ({ s, env: { JWT_SECRET: s } }),
  (s: string) => ({ s, env: { POSTGRES_PASSWORD: s } }),
  (s: string) => ({ s, env: { ALCHEMY_API_KEY: s } }),
  (s: string) => ({ s, env: { OPERATOR_TOKEN: s } }),
  (s: string) => ({ s, env: { REDIS_URL: `redis://:${s}@cache:6379` } }),
  (s: string) => {
    try {
      return { s, env: { DATABASE_URL: `postgres://u:${encodeURIComponent(s)}@db:5432/x`, POSTGRES_PASSWORD: s } };
    } catch {
      return { s, env: { POSTGRES_PASSWORD: s } };
    }
  },
  (raw: string) => {
    const s = inPath(raw);
    return { s, env: { CHAIN_RPC_URL_MAIN: `https://rpc.example/v2/${s},https://backup.example/k/${s}` } };
  },
  (raw: string) => {
    const s = inPath(raw);
    return { s, env: { MORAILS_URL: `https://deep-index.example/api/${s}/v2` } };
  },
);

const forms = (s: string): string[] => {
  const out = new Set([s, JSON.stringify(s).slice(1, -1)]);
  try {
    out.add(encodeURIComponent(s));
  } catch {
    // a lone surrogate has no URL encoding
  }
  return [...out];
};

/** every string inside a parsed JSON value */
const stringsOf = (value: unknown, out: string[] = []): string[] => {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) value.forEach((v) => stringsOf(v, out));
  else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      out.push(k);
      stringsOf(v, out);
    }
  }
  return out;
};

class Account {
  constructor(
    public username: string,
    public password: string,
    public note: string,
  ) {}
}

/** lines through the real logger path (pino-http with loggerParams: hook + redacting sink) */
const realLogger = () => {
  const lines: string[] = [];
  const params = loggerParams({ production: true, sink: { write: (l: string) => lines.push(l) } });
  const logger = (pinoHttp as unknown as (...a: unknown[]) => { logger: Record<string, (...a: unknown[]) => void> })(
    ...(params.pinoHttp as unknown[]),
  ).logger;
  return { logger, lines };
};

/** the outputs of every log path for one secret */
const corpus = (s: string): { text: string[]; json: string[] } => {
  const { logger, lines } = realLogger();
  logger.info.call(logger, { detail: `x ${s} y`, nested: { password: s, list: [s] } }, `msg ${s}`);
  logger.error.call(logger, Object.assign(new Error(`failed ${s}`), { row: new Account('u', s, `n ${s}`) }));
  logger.info.call(logger, { model: new Map([['k', s]]), dto: new Account('v', s, s) }, 'dto');
  logger.info.call(logger, `json ${JSON.stringify({ password: s, user: 'u', other: `a${s}b` })}`);
  logger.info.call(logger, `url https://user:${s}@host.example/p and https://rpc.example/v2/${s}?key=${s}`);
  const text = [
    redactText(`prefix${s}suffix`),
    redactText(`https://user:${s}@host.example/path`),
    redactText(`https://user:${(() => { try { return encodeURIComponent(s); } catch { return s; } })()}@host.example/path`),
    redactText(`password=${s}`),
    JSON.stringify(redactForLog({ a: `x${s}y`, dto: new Account('w', s, `z${s}`), err: new Error(`e ${s}`) })),
    redactedErrorText(new Error(`boom ${s}`)),
    JSON.stringify(prepareForLog(`${'a'.repeat(MAX_LOG_STRING - 5)}${s}`)),
  ];
  const json = [
    redactLine(JSON.stringify({ level: 30, msg: `x ${s} y` })),
    redactLine(JSON.stringify({ msg: JSON.stringify({ password: s, other: s, n: null }) })),
    redactLine(JSON.stringify({ msg: `line\n${s}\n`, secret: s })),
    ...lines,
  ];
  return { text, json };
};

describe('property 1: no configured secret survives any log path', () => {
  it('fast-check, seeded', () => {
    fc.assert(
      fc.property(secretArb, configArb, (generated, config) => {
        const { s, env } = config(generated);
        setSecretSourceForTests(() => secretValuesOf(env));
        const { text, json } = corpus(s);
        for (const out of [...text, ...json]) {
          for (const form of forms(s)) {
            if (out.includes(form)) throw new Error(`a form of the secret survived in: ${out.slice(0, 300)}`);
          }
        }
        for (const line of json) {
          const parsed = JSON.parse(line); // property 2 on these lines as well
          for (const str of stringsOf(parsed)) {
            if (str.includes(s)) throw new Error(`the secret survived inside a JSON string: ${str.slice(0, 300)}`);
          }
        }
      }),
      { seed: 20261208, numRuns: 400 },
    );
  });
});

const KEYS = [
  'password', 'secret', 'privateKey', 'apiKey', 'api_key', 'token', 'authorization', 'cookie', 'mnemonic',
  'seed', 'jwt', 'msg', 'url', 'data', 'user', 'DB_PASSWORD', 'x-api-key', 'access_token',
];

/** strings that exercise every step: URLs, credentials, JWTs, PEM, escapes, secrets */
const textArb = (secrets: string[]) =>
  fc.oneof(
    fc.string(),
    fc.constantFrom(
      'https://user:pw@rpc.example/v2/KEY0123abcd?key=zz#f',
      'ipfs://QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG/1.json',
      'password=hunter2, next',
      'password: "quoted" x',
      '\\npassword=a',
      'Bearer abc.def.ghi',
      'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig',
      '-----BEGIN PRIVATE KEY-----MIIE',
      '-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----',
      '{"password":null,"a":1}',
      '{"secret":[1,{"b":"c"}],"z":true}',
      '\\u0041',
      '"',
      '\\',
      '\n',
    ),
    ...(secrets.length ? [fc.constantFrom(...secrets).map((s) => `pre${s}post`), fc.constantFrom(...secrets)] : []),
  );

const jsonArb = (secrets: string[]) =>
  fc.letrec((tie) => ({
    value: fc.oneof(
      { depthSize: 'small' },
      fc.constant(null),
      fc.boolean(),
      fc.integer(),
      fc.double({ noNaN: true, noDefaultInfinity: true }),
      textArb(secrets),
      tie('object'),
      fc.array(tie('value'), { maxLength: 4 }),
      // JSON text inside a string
      tie('object').map((o) => JSON.stringify(o)),
    ),
    object: fc.dictionary(fc.oneof(fc.constantFrom(...KEYS), fc.string({ maxLength: 8 })), tie('value'), {
      maxKeys: 5,
    }),
  })).object;

describe('property 2: redacting a valid JSON line gives a valid JSON line', () => {
  it('fast-check, seeded', () => {
    fc.assert(
      fc.property(
        fc.array(secretArb, { maxLength: 3 }).chain((secrets) => fc.tuple(fc.constant(secrets), jsonArb(secrets))),
        ([secrets, object]) => {
          setSecretSourceForTests(() => secretValuesOf(Object.fromEntries(secrets.map((s, i) => [`S${i}_SECRET`, s]))));
          const line = JSON.stringify({ level: 30, time: 1, ...object });
          const out = redactLine(line);
          try {
            JSON.parse(out);
          } catch (error) {
            throw new Error(`invalid JSON after redaction:\nin:  ${line.slice(0, 400)}\nout: ${out.slice(0, 400)}`);
          }
          // idempotent
          expect(redactLine(out)).toBe(out);
        },
      ),
      { seed: 20261208, numRuns: 1500 },
    );
  });
});
