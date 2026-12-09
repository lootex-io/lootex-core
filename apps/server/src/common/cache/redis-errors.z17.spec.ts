/**
 * Review 8, Z17: a Redis that can not persist (RDB `bgsave` failed with
 * `stop-writes-on-bgsave-error yes`) refuses every write with
 * `MISCONF ...`. That reply was not classified as "unavailable", so a
 * request that needed the state store answered 500 instead of 503 with
 * Retry-After. Likewise a command that failed because the client is not
 * connected and has no offline queue ("Stream isn't writeable") and a
 * `CLUSTERDOWN` / `TRYAGAIN` reply.
 */
import { isRedisUnavailable } from './redis-errors';

const reply = (message: string) => Object.assign(new Error(message), { name: 'ReplyError' });

describe('Z17: every "Redis can not do it now" reply is unavailable (503), never 500', () => {
  it.each([
    'MISCONF Redis is configured to save RDB snapshots, but it is currently not able to persist on disk. Commands that may modify the data set are disabled',
    'OOM command not allowed when used memory > \'maxmemory\'.',
    "READONLY You can't write against a read only replica.",
    'LOADING Redis is loading the dataset in memory',
    'MASTERDOWN Link with MASTER is down and replica-serve-stale-data is set to no.',
    'TRYAGAIN Multiple keys request during rehashing of slot',
    'CLUSTERDOWN The cluster is down',
  ])('%s', (message) => {
    expect(isRedisUnavailable(reply(message))).toBe(true);
  });

  it('a client without offline queue, not connected', () => {
    expect(
      isRedisUnavailable(new Error("Stream isn't writeable and enableOfflineQueue options is false")),
    ).toBe(true);
  });

  it('a programming error is not', () => {
    expect(isRedisUnavailable(reply('ERR wrong number of arguments for \'get\' command'))).toBe(false);
    expect(isRedisUnavailable(reply('WRONGTYPE Operation against a key holding the wrong kind of value'))).toBe(false);
  });
});
