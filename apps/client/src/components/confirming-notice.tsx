import type { SyncUnconfirmed } from '@/sdk/exports/marketplace';

/**
 * Shown after a sale / cancel transaction while the order book has not yet
 * applied it: it waits for EVENT_POLLER_CONFIRMATIONS blocks (default 5,
 * about 10 s; product owner 2026-12-08), and pages show the old listing or
 * offer until then.
 */
export const ConfirmingNotice = ({
  progress,
}: {
  progress?: SyncUnconfirmed;
}) => (
  <p className="text-sm text-muted-foreground" aria-live="polite">
    Confirming on chain
    {progress
      ? ` (${Math.min(progress.confirmations, progress.required)} of ${progress.required} blocks)`
      : ''}
    … the marketplace updates once the transaction is confirmed.
  </p>
);
