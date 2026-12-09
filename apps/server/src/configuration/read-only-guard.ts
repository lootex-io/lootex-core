/**
 * READ_ONLY_GUARD: what the runtime read-only guard (common/read-only/) does
 * when a GET handler writes more than its declaration allows (third review
 * T3):
 *
 *   throw  the write is refused (the SQL statement or Redis command fails)
 *          and the request answers 500; background work started by the
 *          request fails the same way
 *   log    the write runs and is logged as an error ("READ_ONLY_GUARD ...")
 *   off    no checks (no AsyncLocalStorage bookkeeping per request either)
 *
 * Default: `throw` when NODE_ENV is test or development, `off` otherwise
 * (production). Read on every check, so a test can change it per case.
 */
export type ReadOnlyGuardMode = 'throw' | 'log' | 'off';

const MODES: readonly ReadOnlyGuardMode[] = ['throw', 'log', 'off'];

export const readOnlyGuardMode = (
  source: NodeJS.ProcessEnv = process.env,
): ReadOnlyGuardMode => {
  const raw = (source.READ_ONLY_GUARD ?? '').trim().toLowerCase();
  if (raw) {
    if (!(MODES as readonly string[]).includes(raw)) {
      throw new Error(
        `READ_ONLY_GUARD must be one of ${MODES.join(' | ')}, not "${raw}"`,
      );
    }
    return raw as ReadOnlyGuardMode;
  }
  const nodeEnv = source.NODE_ENV || 'development';
  return nodeEnv === 'test' || nodeEnv === 'development' ? 'throw' : 'off';
};
