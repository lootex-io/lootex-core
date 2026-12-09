/**
 * Review 8, Z12(b): `CacheService.takeCache` (consume once: sign-in
 * challenges) ran MULTI GET+DEL and looked at the GET result only. When the
 * DEL failed (a read-only failover replica, OOM, ...) it still returned the
 * value, which stayed in Redis: the same challenge could be consumed again
 * (replay window). Now any failed part of the transaction is
 * StateStoreUnavailableError (503) and the value is never returned.
 */
import { CacheService } from './cache.service';
import { StateStoreUnavailableError } from './redis-errors';

const replyError = (message: string) => Object.assign(new Error(message), { name: 'ReplyError' });

const serviceWith = (exec: () => Promise<unknown>) =>
  new CacheService({
    store: { getClient: () => ({ multi: () => ({ get: () => ({ del: () => ({ exec }) }) }) }) },
  } as any);

describe('Z12(b): takeCache checks every result of MULTI GET+DEL', () => {
  it('GET and DEL succeed: the value, once', async () => {
    const service = serviceWith(async () => [
      [null, JSON.stringify({ nonce: 'n1' })],
      [null, 1],
    ]);
    await expect(service.takeCache('auth:challenge:x')).resolves.toEqual({ nonce: 'n1' });
  });

  it('nothing stored: undefined', async () => {
    const service = serviceWith(async () => [
      [null, null],
      [null, 0],
    ]);
    await expect(service.takeCache('auth:challenge:x')).resolves.toBeUndefined();
  });

  it('DEL failed (read-only replica): 503, the value is NOT returned', async () => {
    const service = serviceWith(async () => [
      [null, JSON.stringify({ nonce: 'n1' })],
      [replyError("READONLY You can't write against a read only replica."), null],
    ]);
    await expect(service.takeCache('auth:challenge:x')).rejects.toBeInstanceOf(StateStoreUnavailableError);
  });

  it('a value was read but DEL removed nothing (someone else took it): not returned twice', async () => {
    const service = serviceWith(async () => [
      [null, JSON.stringify({ nonce: 'n1' })],
      [null, 0],
    ]);
    await expect(service.takeCache('auth:challenge:x')).rejects.toBeInstanceOf(StateStoreUnavailableError);
  });

  it('transaction aborted (exec answers null) or a short answer: 503', async () => {
    await expect(serviceWith(async () => null).takeCache('k')).rejects.toBeInstanceOf(StateStoreUnavailableError);
    await expect(serviceWith(async () => [[null, '"v"']]).takeCache('k')).rejects.toBeInstanceOf(
      StateStoreUnavailableError,
    );
  });
});
