/**
 * Review 5, GAP 2 (client): code that runs on text from data (an order, a
 * token's metadata, a stored URL) must take time linear in it. The same
 * helper and inputs as the server's apps/server/src/test-support/linear-time.ts
 * (the packages share no test code): `assertLinearTime` fails at the first
 * size over `fixedMs + perMbMs * size / 1 MB`; `ADVERSARIAL_INPUTS` are runs
 * built against regexes (one character, separators, almost-matching prefixes).
 */
export const MB = 1024 * 1024;
export const LINEAR_SIZES = [16 * 1024, 128 * 1024, 1 * MB, 2 * MB];

const repeatTo = (unit: string, n: number) =>
  unit.repeat(Math.max(1, Math.floor(n / unit.length)));

export const ADVERSARIAL_INPUTS: Record<string, (n: number) => string> = {
  'one letter': (n) => 'a'.repeat(n),
  'dotted words': (n) => repeatTo('a.', n),
  colons: (n) => ':'.repeat(n),
  'at signs': (n) => '@'.repeat(n),
  percents: (n) => '%'.repeat(n),
  slashes: (n) => '/'.repeat(n),
  backslashes: (n) => '\\'.repeat(n),
  'mixed separators': (n) => repeatTo('a.@:%/-+_', n),
  'whitespace run': (n) => repeatTo(' \t', n),
  'control characters': (n) => repeatTo('\u0000\u001f\u007f', n),
  'https then letters': (n) => `https://${repeatTo('a.', n - 8)}`,
  'https then spaces': (n) => `https://a${' '.repeat(n - 9)}x`,
  'root path then backslashes': (n) => `/${'\\'.repeat(n - 1)}`,
  'data image, many parameters': (n) => `data:image/png${repeatTo(';a=b', n - 20)},x y`,
  'data image, no comma': (n) => `data:image/png${repeatTo(';abc', n - 20)}`,
  'data image, body then space': (n) => `data:image/png,${'a'.repeat(n - 20)} `,
  'scheme without body': (n) => repeatTo('a:/', n),
  'digits and dots': (n) => repeatTo('1.', n),
  'hex digits': (n) => `0x${'f'.repeat(n - 2)}`,
};

export const assertLinearTime = (
  name: string,
  run: (input: string) => unknown,
  make: (n: number) => string,
  { sizes = LINEAR_SIZES, fixedMs = 100, perMbMs = 400 } = {},
) => {
  const runs: Array<{ size: number; ms: number }> = [];
  run(make(1024));
  for (const size of sizes) {
    const input = make(size);
    const start = performance.now();
    run(input);
    const ms = performance.now() - start;
    runs.push({ size, ms: Math.round(ms * 10) / 10 });
    const budget = fixedMs + (perMbMs * size) / MB;
    if (ms > budget) {
      throw new Error(
        `${name}: ${size} chars took ${ms.toFixed(0)} ms (budget ${budget.toFixed(0)} ms; runs ${JSON.stringify(runs)}): not linear`,
      );
    }
  }
  return runs;
};
