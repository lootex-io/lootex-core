/**
 * Review 5, GAP 2: code that runs on attacker-controlled text must take time
 * linear in the text's length. A quadratic regex (the log redactor's URL
 * pattern, V2) turned one 1 MB request into minutes of a blocked event loop.
 *
 * `assertLinearTime` runs a function on inputs of growing size and fails as
 * soon as one run exceeds `fixedMs + perMbMs * size / 1 MB` (it stops at the
 * first size over budget, so a quadratic function fails in about a second,
 * not after minutes). `ADVERSARIAL_INPUTS` are inputs designed against the
 * regexes of this code base: long runs of one character, of separators
 * (`.`, `@`, `:`, `%`, `/`, `\`), of almost-matching prefixes (a credential
 * name without a value, `scheme:/` without a body, `eyJ` without the dots of
 * a JWT), each of which drives a backtracking pattern to retry from every
 * position.
 */

export const MB = 1024 * 1024;

/** default sizes, in characters: 16 KB .. 2 MB */
export const LINEAR_SIZES = [16 * 1024, 128 * 1024, 1 * MB, 2 * MB];

/** `unit` repeated to (about) n characters */
export const repeatTo = (unit: string, n: number) =>
  unit.repeat(Math.max(1, Math.floor(n / unit.length)));

export const ADVERSARIAL_INPUTS: Record<string, (n: number) => string> = {
  'one letter': (n) => 'a'.repeat(n),
  'dotted words (a.a.a.)': (n) => repeatTo('a.', n),
  'JSON key of dotted words': (n) => `{"${repeatTo('a.', n - 6)}":1}`,
  colons: (n) => ':'.repeat(n),
  'at signs': (n) => '@'.repeat(n),
  percents: (n) => '%'.repeat(n),
  slashes: (n) => '/'.repeat(n),
  backslashes: (n) => '\\'.repeat(n),
  'escaped quotes': (n) => repeatTo('\\"', n),
  'mixed separators': (n) => repeatTo('a.@:%/-+_', n),
  'whitespace run': (n) => repeatTo(' \t', n),
  'scheme without body': (n) => repeatTo('a:/', n),
  'long scheme then URL': (n) => `${'a'.repeat(n - 12)}://h/p?k=v`,
  'long host': (n) => `https://${repeatTo('a.', n - 8)}`,
  'long userinfo (many @)': (n) => `redis://${repeatTo(':p@', n - 8)}h`,
  'many URLs': (n) => repeatTo('https://a/b ', n),
  'credential name, no value': (n) => repeatTo('password=', n),
  'credential name then spaces': (n) => `password=${' '.repeat(n - 9)}`,
  'credential name, spaces, colon': (n) => `password${' '.repeat(n - 10)}:`,
  'quoted credential names': (n) => repeatTo('"password":"', n),
  'escaped quoted credential names': (n) => repeatTo('\\"password\\":\\"', n),
  'unterminated quoted value': (n) => `"password":"${'x'.repeat(n - 12)}`,
  'query keys without values': (n) => repeatTo('?key=&token=&', n),
  'Bearer runs': (n) => repeatTo('Bearer ', n),
  'JWT-like prefixes': (n) => repeatTo('eyJ-', n),
  'JWT-like dots': (n) => repeatTo('eyJa.', n),
  'PEM headers without end': (n) => repeatTo('-----BEGIN PRIVATE KEY-----', n),
  'digits and dots': (n) => repeatTo('1.', n),
  'brackets (query lists)': (n) => repeatTo('a[0]', n),
  'percent-encoded brackets': (n) => repeatTo('%5B%5D', n),
};

const now = () => Number(process.hrtime.bigint()) / 1e6;

/**
 * Shared CI runners (2 vCPU, noisy neighbours) run these about 2-3x slower
 * than a laptop. The budgets scale by `TIMING_BUDGET_SCALE` (default 3 when
 * `CI` is set, else 1). A quadratic function still fails: it grows 4x per
 * doubling, so it overshoots a 3x budget by the 1-2 MB runs.
 */
export const TIMING_BUDGET_SCALE =
  Number(process.env.TIMING_BUDGET_SCALE) || (process.env.CI ? 3 : 1);

export type LinearRun = { size: number; ms: number };

export const assertLinearTime = (
  name: string,
  run: (input: string) => unknown,
  make: (n: number) => string,
  {
    sizes = LINEAR_SIZES,
    fixedMs = 100,
    perMbMs = 400,
  }: { sizes?: number[]; fixedMs?: number; perMbMs?: number } = {},
): LinearRun[] => {
  const runs: LinearRun[] = [];
  // warm up (JIT, regex compilation)
  run(make(1024));
  for (const size of sizes) {
    const input = make(size);
    const start = now();
    run(input);
    const ms = now() - start;
    runs.push({ size, ms: Math.round(ms * 10) / 10 });
    const budget = (fixedMs + (perMbMs * size) / MB) * TIMING_BUDGET_SCALE;
    if (ms > budget) {
      throw new Error(
        `${name}: ${size} chars took ${ms.toFixed(0)} ms (budget ${budget.toFixed(0)} ms; ` +
          `runs ${JSON.stringify(runs)}): not linear`,
      );
    }
  }
  return runs;
};
