// Y1 red: the STATE store's client AS FOUND (default ioredis options of the
// CacheModule) while Redis is down: a lock (SET NX EX, CacheService.setIfAbsent)
const net = require('net');
const path = require('path');
const { create } = require(path.join(process.argv[2], 'node_modules/cache-manager-ioredis'));
(async () => {
  const s = net.createServer((c) => c.destroy());
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const client = create({ host: '127.0.0.1', port: s.address().port }).getClient();
  client.on('error', () => undefined);
  const start = Date.now();
  const res = await Promise.race([
    client.set('job-lock:x', '1', 'EX', 5, 'NX').then(() => 'answered', (e) => 'threw ' + e.message),
    new Promise((r) => setTimeout(() => r('still waiting'), 8000)),
  ]);
  console.log(`AS FOUND state store down: job lock SET NX: ${res} after ${Date.now() - start} ms (a request / poller round hangs instead of a 503 / logged skip)`);
  process.exit(0);
})();
