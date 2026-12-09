/**
 * Review 5, V4: the redactor removed only the first word after a credential
 * name (`"Authorization":"Basic dXNl…"` kept the credential, `password: "my
 * secret phrase"` kept "secret phrase") and cut a URL's user info at the
 * first `@` (`redis://:p/ss@w0rd@host` logged `redis://:p`).
 *
 * A corpus of credential forms, as they reach a log line: raw text, a pino
 * JSON line (the text JSON-escaped once), and a JSON line whose message is
 * itself JSON (escaped twice). None of the secret parts may survive; the
 * text around them must; a JSON line must stay JSON.
 *
 * RED before the fix: $R5/red/V4-red.txt.
 */
import { REDACTED, redactLine, redactText, setSecretSourceForTests } from './redact';

// @types/jest is not installed in this workspace; declare the globals used here.
declare const describe: any, it: any, expect: any, beforeAll: any, afterAll: any;

const JWT = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
const PK = `0x${'ab12'.repeat(16)}`;
const MNEMONIC = 'test test test test test test test test test test test junk';

/** [name, text, secret parts that must go, parts that must stay] */
const CORPUS: Array<[string, string, string[], string[]]> = [
  ['Basic, JSON header', '{"headers":{"Authorization":"Basic dXNlcjpwYXNzd29yZA=="}}', ['dXNlcjpwYXNzd29yZA'], ['"headers"']],
  ['Basic, header line', 'Authorization: Basic dXNlcjpwYXNzd29yZA==', ['dXNlcjpwYXNzd29yZA'], ['Authorization']],
  ['Bearer, header line', `authorization: Bearer ${JWT}`, ['eyJhbGci', 'SflKxw'], ['authorization']],
  ['Bearer, query-style', `authorization=Bearer abc.def.ghi&page=2`, ['abc.def', 'ghi'], ['page=2']],
  ['Bearer, bare in text', `calling with Bearer s3cr3tT0ken99 now`, ['s3cr3tT0ken99'], ['calling with', 'now']],
  ['cookie header', `cookie: jwt=${JWT}; session=s3ssi0nV4lue`, ['eyJhbGci', 's3ssi0nV4lue'], ['cookie']],
  ['set-cookie list', `{"set-cookie":["jwt=abc123secretvalue; Path=/; HttpOnly"]}`, ['abc123secretvalue'], ['set-cookie']],
  ['x-api-key header', 'x-api-key: abcdef0123456789', ['abcdef0123456789'], ['x-api-key']],
  ['JWT in prose', `session ${JWT} expired`, ['eyJhbGci', 'SflKxw'], ['expired']],
  ['private key, JSON', `{"privateKey":"${PK}"}`, [PK.slice(2, 20)], ['privateKey']],
  ['private key, env line', `PRIVATE_KEY=${PK}`, [PK.slice(2, 20)], ['PRIVATE_KEY']],
  ['PEM block', `key: -----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\n-----END PRIVATE KEY----- done`, ['MIIEvQIBADANBgkqhkiG9w0BAQEFAASC'], ['done']],
  ['mnemonic, quoted', `mnemonic: "${MNEMONIC}"`, ['junk', 'test test'], ['mnemonic']],
  ['mnemonic, env line', `MNEMONIC=${MNEMONIC}`, ['junk', 'test test'], ['MNEMONIC']],
  ['seed phrase, JSON', `{"seedPhrase":"${MNEMONIC}"}`, ['junk', 'test test'], ['seedPhrase']],
  ['redis, slash and @ in password', 'connect redis://:p/ss@w0rd@cache.internal:6379/0 failed', ['p/ss', 'w0rd', 'ss@', ':p'], ['cache.internal:6379', 'failed']],
  ['postgres', 'postgres://lootex:pa55word@db:5432/dex', ['pa55word', 'lootex:'], ['db:5432']],
  ['mongodb+srv', 'mongodb+srv://u:mongoPass1@cluster0.example.net/db?retryWrites=true', ['mongoPass1'], ['cluster0.example.net']],
  ['amqp', 'amqp://guest:guestpass@mq:5672', ['guestpass'], ['mq:5672']],
  ['password with spaces, JSON', '{"password":"my secret phrase","user":"bob"}', ['secret phrase', 'my secret'], ['"user":"bob"']],
  ['password with spaces, quoted text', 'password: "my secret phrase" (from form)', ['secret phrase'], ['(from form)']],
  ['password with spaces, key=value', 'DB_PASSWORD=my secret phrase', ['secret phrase', 'my secret'], ['DB_PASSWORD']],
  ['password with an escaped quote, JSON', '{"password":"a\\"b secret","n":1}', ['secret', 'b secret'], ['"n":1']],
  ['client secret', 'client_secret=cl13ntS3cret&grant_type=x', ['cl13ntS3cret'], ['grant_type=x']],
  ['auth token env', 'AUTH_TOKEN=tok-123-abc-456', ['tok-123-abc-456'], ['AUTH_TOKEN']],
  ['query key', 'GET /x?key=abc123&token=t0k3n&page=1', ['abc123', 't0k3n'], ['page=1']],
  ['apikey in parens', '(apikey=E2EKEY0123)', ['E2EKEY0123'], ['(apikey=']],
];

const asJsonLine = (text: string) => `${JSON.stringify({ level: 40, msg: text })}\n`;
const asDoubleJsonLine = (text: string) => `${JSON.stringify({ level: 40, msg: JSON.stringify({ m: text }) })}\n`;

describe('V4: credential forms are redacted to the end of their value', () => {
  beforeAll(() => setSecretSourceForTests(() => []));
  afterAll(() => setSecretSourceForTests());

  for (const [name, text, secrets, kept] of CORPUS) {
    it(name, () => {
      for (const [form, out] of [
        ['raw', redactText(text)],
        ['JSON line', redactLine(asJsonLine(text))],
        ['JSON-in-JSON line', redactLine(asDoubleJsonLine(text))],
      ] as const) {
        for (const secret of secrets) {
          expect([form, out.includes(secret)]).toEqual([form, false]);
        }
        // a credential is replaced by the marker; a URL's user info is dropped
        if (!text.includes('://')) expect([form, out.includes(REDACTED)]).toEqual([form, true]);
        if (form !== 'raw') {
          expect(() => JSON.parse(out)).not.toThrow();
        }
      }
      const out = redactText(text);
      for (const part of kept) expect([part, out.includes(part)]).toEqual([part, true]);
    });
  }

  it('stays readable: our own words, order hashes, a Seaport item token', () => {
    const hash = `0x${'cd'.repeat(32)}`;
    for (const text of [
      'Order not found; cacheKey=collection:best:x; token 39',
      `order ${hash} filled`,
      `{"token":"0x${'11'.repeat(20)}","identifierOrCriteria":"5"}`,
      'Basic auth is not supported',
      'the keyword search found 3 rows',
    ]) {
      expect(redactText(text)).toBe(text);
    }
  });

  it('idempotent', () => {
    for (const [, text] of CORPUS) {
      expect(redactText(redactText(text))).toBe(redactText(text));
    }
  });
});
