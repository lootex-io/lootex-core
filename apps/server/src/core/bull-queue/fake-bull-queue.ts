/**
 * Test support (review 6, X11): an in-memory Bull queue with the job-id
 * rules of Bull 4 that matter here, so a producer can be tested against a
 * failing consumer without Redis (the same scenario against real Bull and
 * Redis: unique-jobs.dbtest.ts):
 *  - `add` with a job id that is stored, in any state, is ignored (Bull
 *    returns the stored job and adds nothing);
 *  - a job that completes / fails is removed when its (merged) options say
 *    `removeOnComplete: true` / `removeOnFail: true`, and kept otherwise
 *    (a number keeps that many: kept here, as it is for the first ones);
 *  - `job.finished()` resolves when the job completed and rejects when it
 *    failed, at once if it already has.
 */
type State = 'waiting' | 'active' | 'completed' | 'failed';

export class FakeBullQueue {
  readonly jobs = new Map<string, FakeJob>();
  /** every add that created a job (ignored adds are not here) */
  readonly added: { name: string; jobId: string; opts: any }[] = [];
  private nextId = 1;

  constructor(private readonly defaultJobOptions: Record<string, unknown> = {}) {}

  async getJob(id: string) {
    return this.jobs.get(String(id)) ?? null;
  }

  async add(name: string, data: unknown, opts: any = {}) {
    const merged = { ...this.defaultJobOptions, ...opts };
    const id = String(merged.jobId ?? `auto-${this.nextId++}`);
    const stored = this.jobs.get(id);
    if (stored) return stored;
    const job = new FakeJob(this, id, name, data, merged);
    this.jobs.set(id, job);
    this.added.push({ name, jobId: id, opts: merged });
    return job;
  }

  async count() {
    return [...this.jobs.values()].filter((j) => j.state === 'waiting').length;
  }

  /** runs every waiting job with `handler` (a rejection fails the job) */
  async drain(handler: (job: FakeJob) => Promise<unknown>) {
    for (const job of [...this.jobs.values()].filter((j) => j.state === 'waiting')) {
      job.state = 'active';
      try {
        await handler(job);
        job.settle('completed');
      } catch (err) {
        job.settle('failed', err as Error);
      }
    }
  }
}

export class FakeJob {
  state: State = 'waiting';
  private waiters: { resolve: () => void; reject: (e: Error) => void }[] = [];
  private error?: Error;

  constructor(
    private readonly queue: FakeBullQueue,
    readonly id: string,
    readonly name: string,
    readonly data: any,
    readonly opts: any,
  ) {}

  async getState() {
    return this.state;
  }

  finished(): Promise<void> {
    if (this.state === 'completed') return Promise.resolve();
    if (this.state === 'failed') return Promise.reject(this.error ?? new Error('failed'));
    return new Promise((resolve, reject) => this.waiters.push({ resolve, reject }));
  }

  async remove() {
    if (this.state === 'active') throw new Error(`Could not remove job ${this.id}: locked`);
    this.queue.jobs.delete(this.id);
  }

  settle(state: 'completed' | 'failed', error?: Error) {
    this.state = state;
    this.error = error;
    const removeOn = state === 'completed' ? this.opts.removeOnComplete : this.opts.removeOnFail;
    if (removeOn === true) this.queue.jobs.delete(this.id);
    for (const w of this.waiters.splice(0)) {
      if (state === 'completed') w.resolve();
      else w.reject(error ?? new Error('failed'));
    }
  }
}
