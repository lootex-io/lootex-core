/**
 * Review 6, X10:
 *   1. prepareForLog passed every non-plain object through untouched, so a
 *      class instance (a Sequelize model, a DTO, an Error's extra field
 *      holding one) reached the line with its credential-named fields in
 *      clear (the text redactor only catches names it knows, and only
 *      string values);
 *   2. a credential-named JSON key whose value is not a string
 *      (`{"password":null,"msg":"x"}`) became `{"password":<redacted>"msg":"x"}`:
 *      the unquoted value ran over the `,` and the replacement was bare text,
 *      so the log line was no longer JSON.
 */
import pinoHttp from 'pino-http';
import {
  REDACTED,
  prepareForLog,
  redactForLog,
  redactLine,
  redactText,
  setSecretSourceForTests,
} from './redact';
import { loggerParams } from './pino-options';

// @types/jest is not installed in this workspace; declare the globals used here.
declare const describe: any, it: any, expect: any, afterEach: any;

afterEach(() => setSecretSourceForTests());

class Account {
  constructor(
    public username: string,
    public password: string,
    public apiKey: string,
  ) {}
}

/** what a Sequelize model looks like to a logger: dataValues + toJSON */
class Model {
  dataValues: Record<string, unknown>;
  constructor(values: Record<string, unknown>) {
    this.dataValues = values;
  }
  toJSON() {
    return { ...this.dataValues };
  }
}

/** one line through the real logger path (loggerParams: hook + redacting sink, as pino-http builds it) */
const logLine = (...args: unknown[]): string => {
  const lines: string[] = [];
  const params = loggerParams({ production: true, sink: { write: (l: string) => lines.push(l) } });
  const logger = (pinoHttp as unknown as (...a: unknown[]) => { logger: { info: unknown } })(
    ...(params.pinoHttp as unknown[]),
  ).logger;
  (logger.info as (...a: unknown[]) => void).apply(logger, args);
  return lines.join('');
};

describe('X10: class instances are shaped like plain objects', () => {
  it('a DTO instance: credential-named fields masked', () => {
    const out = prepareForLog({ account: new Account('alice', 'hunter2-pass', 'k-123456789') });
    expect(JSON.stringify(out)).not.toContain('hunter2-pass');
    expect(JSON.stringify(out)).not.toContain('k-123456789');
    expect(JSON.stringify(out)).toContain('alice');
  });

  it('a Sequelize-like model: its toJSON is walked', () => {
    const out = prepareForLog(new Model({ id: 1, privateKey: '0xdeadbeefcafe0001', name: 'n' }));
    expect(out).toEqual({ id: 1, privateKey: REDACTED, name: 'n' });
  });

  it('an Error with an extra field holding an instance', () => {
    const error = Object.assign(new Error('save failed'), { row: new Account('bob', 'pw-zzzz-0001', 'key-0002-zz') });
    const out = JSON.stringify(prepareForLog(error));
    expect(out).not.toContain('pw-zzzz-0001');
    expect(out).not.toContain('key-0002-zz');
  });

  it('a Map is walked, a cycle is safe, a throwing getter does not throw', () => {
    const map = new Map<string, unknown>([['secret', 'map-secret-0001'], ['ok', 1]]);
    const cyclic: Record<string, unknown> = { a: 1 };
    cyclic.self = cyclic;
    const getter = Object.defineProperty({}, 'boom', {
      enumerable: true,
      get() {
        throw new Error('no');
      },
    });
    const out = JSON.stringify(prepareForLog({ map, cyclic, getter }));
    expect(out).not.toContain('map-secret-0001');
    expect(out).toContain('[Circular]');
    expect(out).toContain('[unreadable]');
  });

  it('the size of what is shaped is bounded (wide and deep)', () => {
    const wide = Array.from({ length: 300 }, (_, i) => ({ i, child: Array.from({ length: 300 }, (_, j) => j) }));
    const start = Date.now();
    const out = JSON.stringify(prepareForLog(wide));
    expect(Date.now() - start).toBeLessThan(500);
    expect(out.length).toBeLessThan(2_000_000);
  });

  it('through the real logger: an instance in a merging object leaks nothing', () => {
    const line = logLine({ account: new Account('carol', 'pw-in-dto-777', 'apikey-in-dto-888') }, 'saved');
    expect(line).not.toContain('pw-in-dto-777');
    expect(line).not.toContain('apikey-in-dto-888');
    expect(() => JSON.parse(line)).not.toThrow();
  });

  it('the console path (redactForLog) shapes instances too', () => {
    const out = JSON.stringify(redactForLog(new Account('dave', 'pw-console-123', 'k-console-456')));
    expect(out).not.toContain('pw-console-123');
  });
});

describe('X10: a non-string credential value keeps a JSON line valid', () => {
  it.each([
    ['null', '{"password":null,"msg":"x"}', '{"password":null,"msg":"x"}'],
    ['true', '{"secret":true,"msg":"x"}', '{"secret":true,"msg":"x"}'],
    ['number', '{"password":12345678,"msg":"x"}', `{"password":"${REDACTED}","msg":"x"}`],
    ['object', '{"privateKey":{"d":"abc","n":[1,2]},"msg":"x"}', `{"privateKey":"${REDACTED}","msg":"x"}`],
    ['array', '{"mnemonic":["w1","w2","w3"],"msg":"x"}', `{"mnemonic":"${REDACTED}","msg":"x"}`],
    ['last key', '{"msg":"x","password":42}', `{"msg":"x","password":"${REDACTED}"}`],
  ])('%s', (_label: string, input: string, expected: string) => {
    const out = redactLine(input);
    expect(() => JSON.parse(out)).not.toThrow();
    expect(out).toBe(expected);
  });

  it('the same inside a JSON string (escaped one level)', () => {
    const line = JSON.stringify({ msg: '{"password":12345678,"user":"u"}' });
    const out = redactLine(line);
    expect(JSON.parse(out).msg).toBe(`{"password":"${REDACTED}","user":"u"}`);
  });

  it('a secret value right after a JSON escape (`\\n` + a secret starting with n) keeps the escape intact', () => {
    setSecretSourceForTests(() => ['nabcdefgh123']);
    const line = JSON.stringify({ msg: 'a\nabcdefgh123 b', other: 'x\\nabcdefgh123' });
    expect(() => JSON.parse(redactLine(line))).not.toThrow();
    expect(redactLine(line)).not.toContain('nabcdefgh123');
  });

  it('a secret ending in a backslash, before an escaped quote', () => {
    setSecretSourceForTests(() => ['abcdefg1\\']);
    const line = JSON.stringify({ msg: 'abcdefg1"x' });
    expect(() => JSON.parse(redactLine(line))).not.toThrow();
  });

  it('a PEM header without footer stops at the end of its string', () => {
    const line = JSON.stringify({ msg: '-----BEGIN PRIVATE KEY-----MIIEabc', next: 'kept' });
    const out = redactLine(line);
    expect(JSON.parse(out).next).toBe('kept');
    expect(out).not.toContain('MIIEabc');
  });

  it('plain text keeps the V4 behaviour (to the end of the line)', () => {
    expect(redactText('password: hunter 2, more')).toBe(`password: ${REDACTED}`);
  });

  it('a credential name after a JSON escape is found (`\\npassword=`)', () => {
    const out = redactLine(JSON.stringify({ msg: 'line1\npassword=hunter22' }));
    expect(out).not.toContain('hunter22');
    expect(() => JSON.parse(out)).not.toThrow();
  });
});
