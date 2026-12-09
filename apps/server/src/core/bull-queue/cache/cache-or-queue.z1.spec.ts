/**
 * Review 8, Z1: a cache HIT of `@CacheOrQueue` awaited Bull (`queue.count()`,
 * `getJob`, `add`) on the request path. Bull's client used ioredis defaults
 * (offline queue, 20 retries per command with backoff), so with the state
 * Redis down and the cache Redis up every cached GET of asset info,
 * collection info and explore assets hung for minutes while a miss answered
 * at once.
 *
 * Here a REAL Bull queue points at a port nobody listens on (the state Redis
 * stopped): the cached answer must come back within REQUEST_BOUND_MS, and
 * the refresh must not be awaited.
 */
import * as net from 'net';
import Bull = require('bull');
import { CacheOrQueue } from './cache-or-queue.decorator';
import { BULL_COMMAND_TIMEOUT_MS, bullRedisOptions } from '@/core/clients/redis-clients';

declare const describe: any, it: any, expect: any, afterAll: any;

const REQUEST_BOUND_MS = 500;

/** a TCP port that is closed (bound, then released) */
const closedPort = async (): Promise<number> =>
  new Promise((resolve) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
  });

class Proxy {
  constructor(public redisService: any, public moduleRef: any, public responseCache: any) {}
  @CacheOrQueue('Q', 'job')
  get(dto: unknown) {
    return Promise.resolve({ fresh: dto });
  }
}

const hit = {
  getCache: async (k: string) => (k.endsWith(':lock') ? undefined : { cached: true }),
  setCache: async () => 0,
};

const queues: Bull.Queue[] = [];
const created: { disconnect: () => void }[] = [];
afterAll(async () => {
  // every ioredis client of the queues stops reconnecting to the closed
  // port (a queue never connected does not close them itself: jest did not
  // exit, and verify's unit stage hung)
  for (const q of queues) {
    for (const client of (q as unknown as { clients?: { disconnect: () => void }[] }).clients ?? []) {
      client.disconnect();
    }
  }
  for (const client of created) client.disconnect();
  await Promise.all(queues.map((q) => q.close(true).catch(() => undefined)));
});

const timed = async <T>(p: Promise<T>) => {
  const started = Date.now();
  const value = await p;
  return { value, ms: Date.now() - started };
};

describe('Z1: a cached answer never waits for Bull (state Redis down)', () => {
  it('as-found Bull options (ioredis defaults): the hit is still served within the bound', async () => {
    const port = await closedPort();
    // the options core.module.ts passed as found: host / port / password only
    // (+ a reconnect strategy that gives up after a few tries, only so that
    // jest can exit afterwards: ioredis' default reconnects for ever. The hit
    // is served before any reconnect matters; `maxRetriesPerRequest` and the
    // offline queue stay the defaults that made the hit wait as found)
    const queue = new Bull('z1-asfound', {
      redis: { host: '127.0.0.1', port, retryStrategy: (times: number) => (times > 3 ? null : 50) },
    });
    queue.on('error', () => undefined);
    queues.push(queue);
    const proxy = new Proxy(hit, { get: async () => queue }, hit);
    const { value, ms } = await timed(proxy.get({ a: 1 }));
    expect(value).toEqual({ cached: true });
    expect(ms).toBeLessThan(REQUEST_BOUND_MS);
  }, 30_000);

  it('factory Bull options: the hit is served within the bound and the producer client fails a command within BULL_COMMAND_TIMEOUT_MS', async () => {
    const port = await closedPort();
    // the factory's options; every client it creates is recorded so that
    // afterAll can stop its reconnects (the factory reconnects for ever, by
    // design: jest would not exit)
    const options = bullRedisOptions({ host: '127.0.0.1', port });
    const queue = new Bull('z1-factory', {
      ...options,
      createClient: (type: 'client' | 'subscriber' | 'bclient') => {
        const client = options.createClient(type);
        created.push(client);
        return client;
      },
    });
    queue.on('error', () => undefined);
    queues.push(queue);
    const proxy = new Proxy(hit, { get: async () => queue }, hit);
    const { value, ms } = await timed(proxy.get({ a: 2 }));
    expect(value).toEqual({ cached: true });
    expect(ms).toBeLessThan(REQUEST_BOUND_MS);
    // the producer client itself fails fast too (no offline queue)
    const count = await timed(queue.count().then(() => 'ok', () => 'failed'));
    expect(count.value).toBe('failed');
    expect(count.ms).toBeLessThan(BULL_COMMAND_TIMEOUT_MS + 1_000);
  }, 30_000);
});
