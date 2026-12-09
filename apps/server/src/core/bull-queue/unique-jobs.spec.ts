/**
 * Review 6, X11 / class 8 (queue robustness): a failed job must never block
 * later jobs of the same key. Guard over every queue producer of the
 * server:
 *  - a fixed job id (`jobId:`) is given only by enqueueUnique
 *    (core/bull-queue/enqueue-unique.ts), which removes a stored completed /
 *    failed job before adding and queues again after a running one;
 *  - `job.finished()` is called only there (it rejects at once for a failed
 *    job: a producer waiting on it never queues again);
 *  - `removeOnFail` / `removeOnComplete` are never anything but `true`
 *    (a kept job blocks its id), and the queues' default job options are
 *    UNIQUE_JOB_OPTIONS.
 * What it found when first switched on: OrderQueueService (jobId +
 * finished(), defaults removeOnFail: 5) and the Order / BiruStore queue
 * defaults (removeOnFail: 5). CacheOrQueue already used removeOnFail: true.
 */
import * as fs from 'fs';
import * as path from 'path';
import { QUEUE_DEFAULT_JOB_OPTIONS } from './bull-queue.module';
import { UNIQUE_JOB_OPTIONS, enqueueUnique } from './enqueue-unique';
import { FakeBullQueue } from './fake-bull-queue';

const SRC = path.resolve(__dirname, '../..');
const ALLOWED = new Set([
  path.join(__dirname, 'enqueue-unique.ts'),
  path.join(__dirname, 'fake-bull-queue.ts'),
]);

const sourceFiles = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === 'node_modules' ? [] : sourceFiles(p);
    return /\.ts$/.test(e.name) && !/\.(spec|dbtest|test)\.ts$/.test(e.name) ? [p] : [];
  });

const offending = (pattern: RegExp) => {
  const hits: string[] = [];
  for (const file of sourceFiles(SRC)) {
    if (ALLOWED.has(file)) continue;
    const lines = fs.readFileSync(file, 'utf8').split('\n');
    lines.forEach((line, i) => {
      if (/^\s*(\/\/|\*)/.test(line)) return; // comments
      if (pattern.test(line)) hits.push(`${path.relative(SRC, file)}:${i + 1}: ${line.trim()}`);
    });
  }
  return hits;
};

describe('class 8: no queue producer can be blocked by a failed job', () => {
  it('a fixed job id is given only through enqueueUnique', () => {
    // (an option `jobId: x`, not a log line `jobId: ${...}`)
    expect(offending(/\bjobId\s*:(?!\s*\$\{)/)).toEqual([]);
  });

  it('job.finished() is awaited only inside enqueueUnique', () => {
    expect(offending(/\.finished\s*\(/)).toEqual([]);
  });

  it('removeOnFail / removeOnComplete are never anything but true', () => {
    expect(offending(/\bremoveOn(Fail|Complete)\s*:\s*(?!true\b)/)).toEqual([]);
    expect(QUEUE_DEFAULT_JOB_OPTIONS).toEqual(UNIQUE_JOB_OPTIONS);
    expect(UNIQUE_JOB_OPTIONS).toEqual({ removeOnComplete: true, removeOnFail: true });
  });
});

describe('enqueueUnique', () => {
  it('a stored failed or completed job of the id (kept by older options) is removed, then the job is added', async () => {
    for (const state of ['failed', 'completed'] as const) {
      const queue = new FakeBullQueue({ removeOnComplete: 5, removeOnFail: 5 });
      await queue.add('j', { n: 1 }, { jobId: 'k', removeOnComplete: 5, removeOnFail: 5 });
      queue.jobs.get('k')!.settle(state);
      expect(queue.jobs.get('k')!.state).toBe(state); // kept
      expect(await enqueueUnique(queue as any, 'j', { n: 2 }, 'k', 'skip')).toBe('queued');
      expect(queue.jobs.get('k')!.state).toBe('waiting');
      expect(queue.jobs.get('k')!.data).toEqual({ n: 2 });
      expect(queue.jobs.get('k')!.opts).toMatchObject(UNIQUE_JOB_OPTIONS);
    }
  });

  it("a running job: 'skip' adds nothing; 'requeue' adds one when it settles", async () => {
    const queue = new FakeBullQueue();
    await enqueueUnique(queue as any, 'j', {}, 'k', 'skip');
    queue.jobs.get('k')!.state = 'active';
    expect(await enqueueUnique(queue as any, 'j', {}, 'k', 'skip')).toBe('pending');
    expect(await enqueueUnique(queue as any, 'j', {}, 'k', 'requeue')).toBe('after-running');
    expect(queue.added).toHaveLength(1);
    queue.jobs.get('k')!.settle('completed');
    await new Promise((r) => setImmediate(r));
    expect(queue.added).toHaveLength(2);
  });
});
