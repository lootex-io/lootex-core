import { Logger } from '@nestjs/common';

/**
 * Starts work the caller does not wait for (cache warm-ups, recounts), with
 * its failure logged instead of becoming an unhandled rejection, which ends
 * the process. Lint (`@typescript-eslint/no-floating-promises`) rejects a
 * promise that is neither awaited nor handled; this is the handled form.
 * Do not use it for work whose failure someone has to act on: a poller's
 * handler must fail so that its progress stops.
 */
export const inBackground = (
  logger: Logger,
  what: string,
  work: Promise<unknown>,
): void => {
  work.catch((err) =>
    logger.warn(`${what} failed in the background: ${err?.message ?? err}`),
  );
};
