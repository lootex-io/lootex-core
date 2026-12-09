/**
 * Scenario 35 (review 8, Z5 - class rule A4): the start-up steps are jobs
 * that retry until done, whatever stopped them.
 *
 * As found: the signed item order repair runs at the API's start under a job
 * lock with a 60 s TTL. A process killed in the middle of it (a redeploy
 * during the upgrade) leaves that lock behind; the restarted process found
 * it held, logged "running on another replica" at info level and skipped
 * the repair, the hash check and the shape sweep - with nothing retrying
 * until yet another restart (legacy orders stayed unrepaired, not offered).
 *
 * Here: legacy orders whose search is slow (eight consideration items, a
 * hash no item order matches: 40,320 orders tried each) are stored; the API
 * is restarted so its start-up repair picks them up; once it is in the
 * middle of them the container is KILLED (SIGKILL: no lock release) and
 * started again at once, within the lock's TTL. The new process must log
 * the held lock (info, stable marker), keep retrying, and complete the
 * repair WITHOUT another restart; the operator view shows the job done.
 * The rows are closed orders (`cancelled`): the repair only logs them, no
 * state changes, nothing offered; they are deleted afterwards.
 */
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { E2E_OPERATOR_TOKEN, apiBaseUrl, chainId, compose, sql, waitFor } from '../helpers/harness';
import { psqlScript } from '../helpers/legacy-seed';

const N = 40;
const hex = (bytes: number) => randomBytes(bytes).toString('hex');
const ids = Array.from({ length: N }, () => randomUUID());
const idList = ids.map((id) => `'${id}'`).join(',');

const repairJob = () =>
  sql(
    `SELECT state, attempts, runner, run_started_at > now() - interval '1 hour', extract(epoch FROM run_started_at)::bigint
       FROM startup_job WHERE name = 'signed-item-order-repair'`,
  )[0];
const logged = () => Number(sql(`SELECT count(*) FROM order_signed_item_repair WHERE order_id IN (${idList})`)[0][0]);
/** when the API container's process was last started (a restart changes it) */
const containerStartedAt = () =>
  execFileSync('docker', ['inspect', '-f', '{{.State.StartedAt}} {{.RestartCount}}', compose('ps', '-q', 'backend-api').trim()], {
    encoding: 'utf8',
  }).trim();
const apiLogsSince = (since: string) => compose('logs', '--no-color', '--since', since, 'backend-api');

const seed = () => {
  const statements: string[] = [];
  for (const [n, id] of ids.entries()) {
    const offerer = `0x${hex(20)}`;
    statements.push(
      `INSERT INTO seaport_order (id, offerer, signature, hash, category, order_type, start_time, end_time,
         is_fillable, is_cancelled, is_expired, is_validated, total_original_consideration_items, zone, zone_hash,
         counter, conduit_key, salt, price, exchange_address, chain_id, per_price, offer_type, status)
       SELECT '${id}', convert_to('${offerer}', 'UTF8'), convert_to('0x${'11'.repeat(65)}', 'UTF8'),
              convert_to('0x${hex(32)}', 'UTF8'), 'listing', 1, extract(epoch FROM now())::int - 86400,
              extract(epoch FROM now())::int + 86400, false, true, false, false, 8,
              convert_to('0x${'0'.repeat(40)}', 'UTF8'), convert_to('0x${'0'.repeat(64)}', 'UTF8'), '0',
              convert_to('0x${'0'.repeat(64)}', 'UTF8'), convert_to('0x${hex(32)}', 'UTF8'), 0.01,
              convert_to('0x${hex(20)}', 'UTF8'), ${chainId}, 0.01, 'Normal', 'cancelled';`,
      `INSERT INTO seaport_order_asset (id, seaport_order_id, side, item_type, token, identifier_or_criteria,
         start_amount, end_amount, recipient, available_amount)
       VALUES ('${randomUUID()}', '${id}', 0, 2, convert_to('0x${hex(20)}', 'UTF8'), convert_to('${n + 1}', 'UTF8'),
               convert_to('1', 'UTF8'), convert_to('1', 'UTF8'), NULL, convert_to('1', 'UTF8'))
       ${Array.from(
         { length: 8 },
         (_, k) =>
           `, ('${randomUUID()}', '${id}', 1, 0, convert_to('0x${'0'.repeat(40)}', 'UTF8'), convert_to('0', 'UTF8'),
               convert_to('${1000 + k}', 'UTF8'), convert_to('${1000 + k}', 'UTF8'), convert_to('0x${hex(20)}', 'UTF8'),
               convert_to('${1000 + k}', 'UTF8'))`,
       ).join('')};`,
    );
  }
  psqlScript(`BEGIN;\n${statements.join('\n')}\nCOMMIT;`);
};

describe('scenario 35: a start-up step killed mid-run completes after a restart within the lock TTL (Z5, A4)', () => {
  afterAll(() => {
    sql(
      `DELETE FROM seaport_order_asset WHERE seaport_order_id IN (${idList});
       DELETE FROM seaport_order WHERE id IN (${idList});`,
    );
  });

  it('kill -9 in the middle of the repair, start again at once: lock held -> pending (info), retried, done without a further restart', async () => {
    seed();
    expect(Number(sql(`SELECT count(*) FROM seaport_order WHERE id IN (${idList})`)[0][0])).toBe(N);

    // start #1: its start-up repair picks the seeded orders up
    compose('restart', 'backend-api');
    await waitFor('the start-up repair to be in the middle of the seeded orders', async () => {
      const n = logged();
      return n >= 2 && n < N - 5 && repairJob()?.[0] === 'running';
    }, { timeoutMs: 180_000, intervalMs: 200 });
    const before = logged();

    // killed mid-step: no lock release; started again within the 60 s TTL
    compose('kill', 'backend-api');
    const killedAt = new Date().toISOString();
    compose('start', 'backend-api');
    const startedAt = containerStartedAt();

    // the new process finds the dead process's lock held: info, stable marker, not an error
    const held = await waitFor(
      'the restarted API to log the held repair lock',
      async () => /STARTUP_JOB signed-item-order-repair state=pending .*reason=lock-held/.test(apiLogsSince(killedAt)),
      { timeoutMs: 90_000 },
    );
    console.log(`[scenario 35] ${before} of ${N} orders repaired before the kill; held lock seen ${held.ms} ms after the start`);

    // ... and completes the repair WITHOUT another restart (TTL 60 s + retry every 30 s + the rest of the work)
    const done = await waitFor(
      'the repair job to be done for the new process',
      async () => repairJob()?.[0] === 'done' && logged() === N,
      { timeoutMs: 300_000, intervalMs: 1000 },
    );
    console.log(`[scenario 35] repair done ${done.ms} ms after the held lock`);
    expect(containerStartedAt()).toBe(startedAt);
    const logs = apiLogsSince(killedAt);
    expect(logs).toMatch(/STARTUP_JOB signed-item-order-repair state=running attempt=\d+/);
    expect(logs).toMatch(/STARTUP_JOB signed-item-order-repair state=done attempt=\d+/);
    // a held lock is not reported as a Redis failure
    expect(logs).not.toMatch(/STARTUP_JOB signed-item-order-repair state=pending .*reason=state-store-error/);
    // the steps after it ran too (as found: skipped with the repair)
    for (const job of ['signed-order-hash-check', 'shape-sweep']) {
      await waitFor(`${job} done`, async () => sql(`SELECT state FROM startup_job WHERE name = '${job}'`)[0]?.[0] === 'done', {
        timeoutMs: 60_000,
      });
    }

    // the operator view (operators only)
    expect((await fetch(`${apiBaseUrl}/v3/operator/startup-jobs`)).status).toBe(401);
    const view = (await (
      await fetch(`${apiBaseUrl}/v3/operator/startup-jobs`, { headers: { 'x-operator-token': E2E_OPERATOR_TOKEN } })
    ).json()) as { jobs: { name: string; state: string; attempts: number }[] };
    expect(view.jobs.find((j) => j.name === 'signed-item-order-repair')).toMatchObject({ state: 'done' });
    expect(view.jobs.map((j) => j.name)).toEqual(
      expect.arrayContaining(['signed-item-order-repair', 'signed-order-hash-check', 'shape-sweep', 'creator-fee-recipients']),
    );
  }, 600_000);
});
