import { Logger } from '@nestjs/common';
import type { Job, Queue } from 'bull';

/**
 * Review 6, X11 (class: a failed job must never block later jobs of the same
 * key). The ONE way to queue a Bull job under a fixed job id
 * (core/bull-queue/unique-jobs.spec.ts fails on a `jobId` anywhere else).
 *
 * Bull ignores an `add` whose job id is still stored, in ANY state: a
 * completed or failed job kept by `removeOnComplete` / `removeOnFail: <n>`
 * blocks its id until it is removed. As found, OrderQueueService used
 * `removeOnFail: 5` and, on finding the job, waited for `job.finished()`,
 * which rejects at once for a failed job: one failed recompute of an asset's
 * best order blocked every later one of that asset.
 *
 * Here:
 *  - jobs are added with UNIQUE_JOB_OPTIONS (removed when done, either way);
 *  - a job of the id that is waiting / delayed / paused: nothing to add (it
 *    will run and see the current data);
 *  - one that is running: `whenActive` decides - 'skip' (a refresh: the
 *    running one is recent enough) or 'requeue' (once it settles, completed
 *    OR failed, the id is queued again: data may have changed after it read
 *    it);
 *  - one that is completed, failed or stuck (left by options from before
 *    this change, or a removal that raced): removed, then the job is added.
 */
export const UNIQUE_JOB_OPTIONS = Object.freeze({
  removeOnComplete: true,
  removeOnFail: true,
});

export type EnqueueResult = 'queued' | 'pending' | 'after-running';

const PENDING_STATES = new Set(['waiting', 'delayed', 'paused']);

const logger = new Logger('enqueueUnique');

export async function enqueueUnique<T>(
  queue: Pick<Queue<T>, 'getJob' | 'add'>,
  name: string,
  data: T,
  jobId: string,
  whenActive: 'skip' | 'requeue',
): Promise<EnqueueResult> {
  const job = (await queue.getJob(jobId)) as Job<T> | null;
  if (job) {
    const state = await job.getState();
    if (PENDING_STATES.has(state)) {
      return 'pending';
    }
    if (state === 'active') {
      if (whenActive === 'skip') {
        return 'pending';
      }
      // not awaited: the caller does not wait for someone else's job
      job
        .finished()
        .catch(() => undefined) // failed: queue it again all the same
        .then(() => enqueueUnique(queue, name, data, jobId, whenActive))
        .catch((err) =>
          logger.warn(`job ${jobId} not queued again: ${err?.message ?? err}`),
        );
      return 'after-running';
    }
    // completed / failed / stuck: free the id
    try {
      await job.remove();
    } catch (err) {
      // removed meanwhile (or taken by a worker): add() below is then
      // either accepted or ignored for a job that will run
      logger.debug(`job ${jobId} (${state}) not removed: ${(err as Error)?.message ?? err}`);
    }
  }
  await queue.add(name, data, { jobId, ...UNIQUE_JOB_OPTIONS });
  return 'queued';
}
