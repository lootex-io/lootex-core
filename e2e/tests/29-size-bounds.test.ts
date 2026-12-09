import { describe, expect, it } from 'vitest';
import { apiBaseUrl } from '../helpers/harness';
import { apiLogSince } from '../helpers/hostile';

/**
 * Review 5, V2 / GAP 2: size bounds of every request, enforced before any
 * regex or validation runs (verification/public-endpoints.md, "Request size
 * bounds"; apps/server/src/common/validators/request-bounds.ts).
 *
 * Before: one unauthenticated `POST auth/web3/sign-in` whose JSON body is a
 * single ~1 MB key `{"a.a.a.…":1}` was answered after minutes, and the API
 * answered nobody else meanwhile: the whitelist error named the key, and the
 * log redactor's quadratic URL pattern ran over it four times.
 *
 * Every abuse here must be answered quickly (< 1 s) with a constant body that
 * does not echo the input, a concurrent normal request must be answered
 * quickly too, and no API log line may carry more than a few KB of the input.
 *
 * E2E_SIZE_BOUNDS_KEY_CHARS shortens the big key (the red run on the old code
 * used 150 000 characters, so that the stalled API recovered within a minute
 * for the other worker on the stack).
 */
const KEY_CHARS = Number(process.env.E2E_SIZE_BOUNDS_KEY_CHARS ?? 1_000_000);
const FAST_MS = 1_000;
const ROOT = apiBaseUrl.replace(/\/api\/?$/, '');
const SIGN_IN = `${apiBaseUrl}/v3/auth/web3/sign-in`;

type Answer = { status: number; body: string; ms: number };

const timed = async (url: string, init: RequestInit = {}): Promise<Answer> => {
  const start = performance.now();
  try {
    const response = await fetch(url, { ...init, signal: AbortSignal.timeout(20_000) });
    const body = await response.text();
    return { status: response.status, body, ms: performance.now() - start };
  } catch (error) {
    return { status: -1, body: String(error), ms: performance.now() - start };
  }
};

const postJson = (body: string) =>
  timed(SIGN_IN, { method: 'POST', headers: { 'content-type': 'application/json' }, body });

const dotted = (n: number) => 'a.'.repeat(Math.floor(n / 2));

/** the body of an over-limit answer: constant, a fixed JSON shape */
const expectConstantRefusal = (answer: Answer, statuses: number[], input?: string) => {
  expect(statuses).toContain(answer.status);
  expect(answer.ms).toBeLessThan(FAST_MS);
  expect(answer.body.length).toBeLessThan(300);
  if (input) expect(answer.body).not.toContain(input.slice(0, 40));
};

describe('scenario 29: request size bounds (V2, GAP 2)', () => {
  it('a ~1 MB JSON key is refused quickly with a constant body, and the API stays responsive', async () => {
    const since = new Date().toISOString();
    const key = dotted(KEY_CHARS);
    const abuse = postJson(`{"${key}":1}`);
    // a normal request sent while the abusive one is being handled
    await new Promise((r) => setTimeout(r, 50));
    const normal = timed(`${ROOT}/health`);
    const [a, n] = await Promise.all([abuse, normal]);
    expect(n.status).toBe(200);
    expect(n.ms).toBeLessThan(FAST_MS);
    expectConstantRefusal(a, [400, 413], key);
    // a second, different key of the same class: the same body
    const b = await postJson(`{"${'b.'.repeat(Math.floor(KEY_CHARS / 2))}":1}`);
    expect(b.body).toBe(a.body);
    // a key under the byte limit (parsed, then refused by the body bounds
    // before the validation pipe or the log see it)
    const parsedKey = dotted(Math.min(KEY_CHARS, 200_000));
    const [c, m] = await Promise.all([postJson(`{"${parsedKey}":1}`), timed(`${ROOT}/health`)]);
    expectConstantRefusal(c, [400], parsedKey);
    expect(m.status).toBe(200);
    expect(m.ms).toBeLessThan(FAST_MS);
    // the log names neither key beyond a few dozen characters
    const log = apiLogSince(since);
    expect(log.includes('a.'.repeat(100))).toBe(false);
    expect(log.includes('b.'.repeat(100))).toBe(false);
    for (const line of log.split('\n')) expect(line.length).toBeLessThan(70_000);
  });

  it('body abuses: over the byte limit, too many keys, too deep, a too long value', async () => {
    const answers = {
      tooLarge: await postJson(`{"x":"${'x'.repeat(2 * 1024 * 1024)}"}`),
      manyKeys: await postJson(
        `{${Array.from({ length: 30_000 }, (_, i) => `"k${i}":1`).join(',')}}`,
      ),
      deep: await postJson(`${'['.repeat(100_000)}${']'.repeat(100_000)}`),
      longValue: await postJson(`{"address":"${dotted(500_000)}"}`),
      longKeyShallow: await postJson(`{"${'k'.repeat(5_000)}":1}`),
    };
    expectConstantRefusal(answers.tooLarge, [413]);
    expectConstantRefusal(answers.manyKeys, [400, 413]);
    expectConstantRefusal(answers.deep, [400, 413]);
    expectConstantRefusal(answers.longValue, [400, 413], dotted(100));
    expectConstantRefusal(answers.longKeyShallow, [400, 413], 'k'.repeat(100));
    // the same class of abuse, the same body
    const again = await postJson(`{"${'q'.repeat(6_000)}":2}`);
    expect(again.body).toBe(answers.longKeyShallow.body);
  });

  it('query abuses: total length, one long key, one long value, too many keys', async () => {
    const explore = `${apiBaseUrl}/v3/explore/collections`;
    const answers = {
      longQuery: await timed(`${explore}?page=1&limit=1&${'z=1&'.repeat(3_500)}`),
      longKey: await timed(`${explore}?${'k'.repeat(2_000)}=1`),
      longValue: await timed(`${explore}?keywords=${dotted(10_000)}`),
      manyKeys: await timed(
        `${explore}?${Array.from({ length: 400 }, (_, i) => `k${i}=1`).join('&')}`,
      ),
    };
    for (const answer of Object.values(answers)) expectConstantRefusal(answer, [400, 414]);
    expect(answers.longValue.body).not.toContain('a.a.a.');
    const again = await timed(`${explore}?${'j'.repeat(3_000)}=1`);
    expect(again.body).toBe(answers.longKey.body);
  });

  it('header abuses: one header over the limit, headers over the total', async () => {
    const one = await timed(`${ROOT}/health`, { headers: { 'x-junk': 'h'.repeat(20_000) } });
    const many = await timed(`${ROOT}/health`, {
      headers: Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`x-junk-${i}`, 'h'.repeat(500)])),
    });
    const perHeader = await timed(`${ROOT}/health`, { headers: { 'x-junk': 'h'.repeat(9_000) } });
    expectConstantRefusal(one, [431]);
    expectConstantRefusal(many, [431]);
    expectConstantRefusal(perHeader, [431]);
    // and the API still answers
    const ok = await timed(`${ROOT}/health`);
    expect(ok.status).toBe(200);
  });
});
