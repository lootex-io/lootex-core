/**
 * `PUT orders/sync/:chainId/:txHash` answers `{ status: 'unconfirmed',
 * confirmations, required }` while the transaction has fewer than the
 * server's EVENT_POLLER_CONFIRMATIONS blocks on top (default 5, product owner
 * 2026-12-08), and what it applied once it has them. The modals use this to
 * show "confirming…" instead of the stale listing / offer until the order
 * book has applied the sale or cancel.
 */
export type SyncUnconfirmed = {
  status: 'unconfirmed';
  confirmations: number;
  required: number;
};

export const isSyncUnconfirmed = (answer: unknown): answer is SyncUnconfirmed =>
  typeof answer === 'object' &&
  answer !== null &&
  (answer as { status?: unknown }).status === 'unconfirmed';

export type SyncOutcome<R> =
  | { applied: true; result: R }
  /** still unconfirmed after every attempt: the pollers apply it later anyway */
  | { applied: false; last?: SyncUnconfirmed };

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Calls `sync` until the server applied the transaction (any answer that is
 * not "unconfirmed"), reporting progress; at most `maxAttempts` calls,
 * `intervalMs` apart. A failed call is retried; the last failure is thrown.
 */
export const syncUntilApplied = async <R>({
  sync,
  onProgress,
  intervalMs = 2000,
  maxAttempts = 30,
  sleep = wait,
}: {
  sync: () => Promise<R | SyncUnconfirmed>;
  onProgress?: (progress: SyncUnconfirmed) => void;
  intervalMs?: number;
  maxAttempts?: number;
  sleep?: (ms: number) => Promise<unknown>;
}): Promise<SyncOutcome<R>> => {
  let last: SyncUnconfirmed | undefined;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const answer = await sync();
      if (!isSyncUnconfirmed(answer)) return { applied: true, result: answer };
      last = answer;
      onProgress?.(answer);
    } catch (error) {
      if (attempt === maxAttempts) throw error;
    }
    if (attempt < maxAttempts) await sleep(intervalMs);
  }
  return { applied: false, last };
};
