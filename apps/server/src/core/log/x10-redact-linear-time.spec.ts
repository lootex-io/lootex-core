/**
 * Review 6 (X1 / X10): the new redaction steps stay linear (round 5, V2):
 * JSON-context credential values (objects, arrays, literals), secrets next
 * to escapes, secrets made of backslashes in long backslash runs, clipping
 * with a long secret (was quadratic in the secret's length), and walking
 * class instances.
 */
import { assertLinearTime, repeatTo } from '@/test-support/linear-time';
import {
  clip,
  prepareForLog,
  redactLine,
  redactText,
  redactUnclipped,
  setSecretSourceForTests,
} from './redact';

// @types/jest is not installed in this workspace; declare the globals used here.
declare const describe: any, it: any, afterEach: any;

afterEach(() => setSecretSourceForTests());

const INPUTS: Record<string, (n: number) => string> = {
  'JSON null credentials': (n) => `{${repeatTo('"password":null,', n - 10)}"a":1}`,
  'JSON number credentials': (n) => `{${repeatTo('"password":1234,', n - 10)}"a":1}`,
  'nested credential objects, unclosed': (n) => repeatTo('{"password":', n),
  'nested credential arrays, unclosed': (n) => repeatTo('"secret":[', n),
  'escaped JSON credential numbers': (n) => repeatTo('\\"password\\":1,', n),
  'escapes before secrets': (n) => repeatTo('\\nabcdefgh123', n),
  'backslash run': (n) => '\\'.repeat(n),
  'unicode escapes': (n) => repeatTo('\\u0041', n),
};

describe('X10: redaction stays linear', () => {
  for (const [shape, make] of Object.entries(INPUTS)) {
    it(shape, () => {
      setSecretSourceForTests(() => ['nabcdefgh123', '\\\\\\\\\\\\\\\\', 'u0041u0041']);
      assertLinearTime(`redactUnclipped(${shape})`, redactUnclipped, make);
      assertLinearTime(`redactText(${shape})`, redactText, make);
      assertLinearTime(`redactLine(${shape})`, (s) => redactLine(`{"level":40,"msg":${JSON.stringify(s)}}\n`), make);
    });
  }

  it('clip with a long secret whose prefix ends the cut', () => {
    // the cut falls inside the secret's head: the whole head is compared
    const secret = `K${'x'.repeat(2_200_000)}`;
    setSecretSourceForTests(() => [secret]);
    assertLinearTime('clip', (s) => clip(s, s.length - 1), (n) => `${'a '.repeat(100)}${secret.slice(0, n)}`);
  });

  it('class instances, wide', () => {
    class Row {
      constructor(public values: Record<string, unknown>) {}
    }
    assertLinearTime(
      'prepareForLog(instances)',
      (s) => prepareForLog(Array.from({ length: 200 }, () => new Row({ password: s, n: Array.from({ length: 200 }, () => new Row({ s })) }))),
      (n) => 'p'.repeat(Math.min(n, 4096)),
    );
  });
});
