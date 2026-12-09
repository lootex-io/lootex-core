// Y1 red: the cached-answer path AS FOUND (CacheService over the CacheModule's
// cache-manager-ioredis client with default ioredis options) against a Redis
// that is down / slow. Same scenarios as redis-roles.y1.spec.ts.
const net = require('net');
const path = require('path');
const { create } = require(path.join(process.argv[2], 'node_modules/cache-manager-ioredis'));
const listen = (onConn) => new Promise((r) => { const s = net.createServer(onConn); s.listen(0, '127.0.0.1', () => r([s, s.address().port])); });
const timed = async (label, fn, limit) => {
  const start = Date.now();
  const res = await Promise.race([fn().then((v) => ['answered', v], (e) => ['threw', e.message]), new Promise((r) => setTimeout(() => r(['still waiting', null]), limit))]);
  console.log(`${label}: ${res[0]} after ${Date.now() - start} ms ${res[1] ? '(' + String(res[1]).slice(0, 80) + ')' : ''}`);
};
(async () => {
  const [down, downPort] = await listen((s) => s.destroy());
  const storeDown = create({ host: '127.0.0.1', port: downPort });
  storeDown.getClient().on('error', () => undefined);
  await timed('AS FOUND down: cache read (CacheService.getCache -> store.get)', () => storeDown.get('k'), 5000);
  const [slow, slowPort] = await listen(() => undefined);
  const storeSlow = create({ host: '127.0.0.1', port: slowPort });
  storeSlow.getClient().on('error', () => undefined);
  await timed('AS FOUND slow: cache read', () => storeSlow.get('k'), 5000);
  process.exit(0);
})();
// state store as found: the same default client; SET NX of a job lock
(async () => {})();
