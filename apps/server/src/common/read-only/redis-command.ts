/**
 * Which Redis commands write, and to which keys (runtime read-only guard,
 * third review T3). A command not on the read list is a write: scripts
 * (EVAL / EVALSHA, which is how bull adds jobs), PUBLISH, and anything new.
 */
const READS = new Set(
  [
    'get', 'mget', 'getrange', 'strlen', 'exists', 'ttl', 'pttl', 'expiretime',
    'type', 'keys', 'scan', 'dbsize', 'randomkey', 'object', 'memory', 'dump',
    'hget', 'hgetall', 'hmget', 'hkeys', 'hvals', 'hlen', 'hexists', 'hscan', 'hstrlen',
    'lrange', 'llen', 'lindex', 'lpos',
    'smembers', 'sismember', 'smismember', 'scard', 'sscan', 'srandmember', 'sinter', 'sunion', 'sdiff',
    'zrange', 'zrangebyscore', 'zrevrange', 'zrevrangebyscore', 'zrangebylex', 'zscore', 'zmscore',
    'zcard', 'zcount', 'zlexcount', 'zrank', 'zrevrank', 'zscan',
    'xrange', 'xrevrange', 'xlen', 'xinfo', 'xread',
    'pfcount', 'getbit', 'bitcount', 'bitpos', 'geopos', 'geodist', 'geohash',
    // connection and transaction control, no data
    'ping', 'echo', 'info', 'time', 'select', 'auth', 'hello', 'client', 'quit',
    'command', 'config', 'cluster', 'readonly', 'role', 'lastsave',
    'multi', 'exec', 'discard', 'watch', 'unwatch',
    // loading a script into the script cache changes no key
    'script',
    // subscriber connections (bull's event client)
    'subscribe', 'psubscribe', 'unsubscribe', 'punsubscribe',
  ],
);

export type RedisEffect =
  | { write: false }
  | { write: true; command: string; keys: string[]; ttl: boolean };

const str = (a: unknown) =>
  Buffer.isBuffer(a) ? a.toString('utf8') : String(a);

/** The keys a write command touches (best effort; `*` when unknown). */
const keysOf = (name: string, args: unknown[]): string[] => {
  switch (name) {
    case 'eval':
    case 'evalsha':
    case 'evalsha_ro':
    case 'eval_ro':
    case 'fcall': {
      const n = Number(str(args[1]));
      return Number.isInteger(n) && n > 0
        ? args.slice(2, 2 + n).map(str)
        : ['*'];
    }
    case 'mset':
    case 'msetnx':
      return args.filter((_, i) => i % 2 === 0).map(str);
    case 'del':
    case 'unlink':
    case 'touch':
      return args.map(str);
    case 'rename':
    case 'renamenx':
    case 'smove':
    case 'rpoplpush':
    case 'lmove':
    case 'brpoplpush':
    case 'blmove':
      return args.slice(0, 2).map(str);
    case 'publish':
      return [`channel:${str(args[0])}`];
    case 'flushdb':
    case 'flushall':
    case 'swapdb':
    case 'restore':
    case 'migrate':
      return ['*'];
    default:
      return args.length ? [str(args[0])] : ['*'];
  }
};

export const classifyRedis = (
  commandName: string,
  args: unknown[] = [],
): RedisEffect => {
  const name = commandName.toLowerCase();
  if (READS.has(name)) return { write: false };
  const upperArgs = args.map((a) => str(a).toUpperCase());
  const ttl =
    name === 'setex' ||
    name === 'psetex' ||
    (name === 'set' && (upperArgs.includes('EX') || upperArgs.includes('PX')));
  return { write: true, command: name, keys: keysOf(name, args), ttl };
};
