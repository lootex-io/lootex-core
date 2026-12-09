import { readdirSync, readFileSync, statSync } from 'fs';
import { join } from 'path';
import { processJobLocks, runExclusive } from './run-exclusive';

/**
 * T9 (review 3). Unit level: the owner token of the job lock, renewal and
 * abort (the same against a real Redis: run-exclusive.dbtest.ts). Class
 * guard: every scheduled job of tasks/** and microservice/** runs under
 * runExclusive.
 */
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('job locks with an owner (processJobLocks)', () => {
  it('only the owner renews or releases; an expired lock can be taken over', async () => {
    let now = 0;
    const locks = processJobLocks(() => now);
    expect(await locks.acquire('k', 'a', 10)).toBe(true);
    expect(await locks.acquire('k', 'b', 10)).toBe(false);
    expect(await locks.release('k', 'b')).toBe(false);
    expect(await locks.renew('k', 'b', 10)).toBe(false);
    expect(await locks.renew('k', 'a', 10)).toBe(true);
    now = 20_000; // a's lock expired
    expect(await locks.acquire('k', 'b', 10)).toBe(true);
    // a can neither extend nor delete b's lock
    expect(await locks.renew('k', 'a', 10)).toBe(false);
    expect(await locks.release('k', 'a')).toBe(false);
    expect(await locks.release('k', 'b')).toBe(true);
    expect(await locks.acquire('k', 'c', 10)).toBe(true);
  });
});

describe('runExclusive', () => {
  it('renews while the job runs and aborts it when the lock is lost', async () => {
    const locks = processJobLocks();
    let lose = false;
    const flaky = {
      acquire: locks.acquire,
      release: locks.release,
      renew: async (key: string, token: string, ttl: number) =>
        !lose && (await locks.renew(key, token, ttl)),
    };
    let aborted = false;
    let checkThrew = false;
    const ran = await runExclusive(
      flaky,
      'job',
      60,
      async (run) => {
        await sleep(30);
        expect(run.signal.aborted).toBe(false);
        lose = true;
        await sleep(40);
        aborted = run.signal.aborted;
        try {
          run.check();
        } catch {
          checkThrew = true;
        }
      },
      undefined,
      { renewEveryMs: 10 },
    );
    expect(ran).toBe(true);
    expect(aborted).toBe(true);
    expect(checkThrew).toBe(true);
  });

  it('a renewal that throws (Redis unreachable) counts as lost', async () => {
    const locks = processJobLocks();
    let aborted = false;
    await runExclusive(
      { ...locks, renew: async () => Promise.reject(new Error('ECONNREFUSED')) },
      'job2',
      60,
      async (run) => {
        await sleep(40);
        aborted = run.signal.aborted;
      },
      undefined,
      { renewEveryMs: 10 },
    );
    expect(aborted).toBe(true);
  });

  it('a job error is passed on and the lock is released', async () => {
    const locks = processJobLocks();
    await expect(
      runExclusive(locks, 'job3', 60, async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(await locks.acquire('job-lock:job3', 'x', 60)).toBe(true);
  });
});

/** Class guard: no @Cron / @Interval / @Timeout / setInterval job outside runExclusive. */
describe('every scheduled job runs under runExclusive (T9)', () => {
  const root = join(__dirname, '..', '..');
  const files = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) return files(path);
      return /\.ts$/.test(name) && !/\.(spec|dbtest)\.ts$/.test(name) ? [path] : [];
    });

  /** The body of method `name` (brace-matched), or undefined. */
  const bodyOf = (source: string, name: string): string | undefined => {
    const def = new RegExp(`\\n\\s*(?:(?:private|protected|public|static)\\s+)*(?:async\\s+)?${name}\\s*\\(`, 'g');
    const match = def.exec(source);
    if (!match) return undefined;
    let i = match.index + match[0].length;
    for (let depth = 1; depth > 0; i++) {
      if (source[i] === '(') depth++;
      if (source[i] === ')') depth--;
    }
    const open = source.indexOf('{', i);
    let depth = 0;
    for (let j = open; j < source.length; j++) {
      if (source[j] === '{') depth++;
      if (source[j] === '}' && --depth === 0) return source.slice(open, j + 1);
    }
    return undefined;
  };

  /** runExclusive in the body, or in the body of a `this.method(` it calls (one level). */
  const guarded = (source: string, name: string) => {
    const body = bodyOf(source, name) ?? '';
    if (body.includes('runExclusive(')) return true;
    return [...body.matchAll(/this\.(\w+)\(/g)].some(([, callee]) =>
      (bodyOf(source, callee) ?? '').includes('runExclusive('),
    );
  };

  it('finds the jobs, and each one is guarded', () => {
    const jobs: string[] = [];
    const unguarded: string[] = [];
    for (const file of [...files(join(root, 'tasks')), ...files(join(root, 'microservice'))]) {
      const source = readFileSync(file, 'utf8');
      const rel = file.slice(root.length + 1);
      for (const [, kind, name] of source.matchAll(
        /@(Cron|Interval|Timeout)\([^\n]*\)\s*\n\s*(?:async\s+)?(\w+)\s*\(/g,
      )) {
        jobs.push(`${rel} @${kind} ${name}`);
        if (!guarded(source, name)) unguarded.push(`${rel} ${name}`);
      }
      for (const match of source.matchAll(/setInterval\(([\s\S]*?)\);/g)) {
        const callee = /this\.(\w+)/.exec(match[1])?.[1];
        jobs.push(`${rel} setInterval ${callee}`);
        if (!callee || !guarded(source, callee)) unguarded.push(`${rel} setInterval ${callee}`);
      }
    }
    // the walker sees the jobs it is meant to see
    expect(jobs.length).toBeGreaterThanOrEqual(8);
    expect(unguarded).toEqual([]);
  });
});
