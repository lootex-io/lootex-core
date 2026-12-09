import { readFileSync } from 'fs';
import { join } from 'path';

declare const describe: any, it: any, expect: any;

/**
 * Review 5 V9, mechanical guard: every method of the order-state writer
 * that writes to the database checks first that the poller / job run it
 * executes in was not told to stop (`assertRunActive`). A new writing
 * method without the check fails here. Private helpers that only run
 * inside a checked method's transaction are listed explicitly.
 */
const ONLY_INSIDE_A_CHECKED_METHOD: Record<string, string> = {
  labelHistory: 'transition (same transaction)',
  adoptRowsWithoutLogIndex: 'applyFill (same transaction)',
};

const WRITE = /\b(UPDATE|INSERT INTO|DELETE FROM)\b|\.bulkCreate\(|\.update\(|\.create\(|\.destroy\(/;

const methodsOf = (source: string) => {
  const lines = source.split('\n');
  const methods: { name: string; body: string }[] = [];
  let current: { name: string; start: number } | undefined;
  const header = /^ {2}(?:private |protected |public )?(?:static )?(?:async )?([A-Za-z_]\w*)\s*\(/;
  lines.forEach((line, i) => {
    const m = header.exec(line);
    if (m && !['if', 'for', 'while', 'switch', 'catch', 'constructor'].includes(m[1])) {
      if (current) methods.push({ name: current.name, body: lines.slice(current.start, i).join('\n') });
      current = { name: m[1], start: i };
    }
  });
  if (current) methods.push({ name: current.name, body: lines.slice(current.start).join('\n') });
  return methods;
};

describe('every writing method of OrderStateService checks the run (review 5 V9)', () => {
  const source = readFileSync(join(__dirname, 'order-state.service.ts'), 'utf8');
  const methods = methodsOf(source);

  it('finds the methods', () => {
    expect(methods.map((m) => m.name)).toEqual(
      expect.arrayContaining(['transition', 'applyFill', 'writeRemaining', 'revalidate']),
    );
  });

  it('a method with a write calls assertRunActive (or is listed as running only inside one)', () => {
    const unchecked = methods
      .filter((m) => WRITE.test(m.body))
      .filter((m) => !m.body.includes('assertRunActive('))
      .filter((m) => !ONLY_INSIDE_A_CHECKED_METHOD[m.name])
      .map((m) => m.name);
    expect(unchecked).toEqual([]);
  });
});
