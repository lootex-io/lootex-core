/**
 * Review 8, class A rule A1 (guard): every outbound client - Redis (ioredis,
 * cache-manager-ioredis, Bull), Postgres (Sequelize), RPC (ethers v5 / v6,
 * viem) and HTTP (axios / HttpModule / fetch) - is built in ONE factory per
 * kind under core/clients/, with explicit connect / command timeouts and
 * bounded retries. This test fails on a client built anywhere else.
 *
 * Exempt: test files (*.spec.ts, *.dbtest.ts, *.test.ts), src/test-support/
 * and src/scripts/ (one-off operator scripts, not request paths), plus the
 * files in EXEMPT below, each with its reason.
 *
 * Run against another tree: A1_GUARD_ROOT=<dir containing src/> (used once
 * to record what the guard found on the as-found code).
 */
import * as fs from 'fs';
import * as path from 'path';

const ROOT = process.env.A1_GUARD_ROOT
  ? path.resolve(process.env.A1_GUARD_ROOT, 'src')
  : path.resolve(__dirname, '../..');
const FACTORIES = 'core/clients/';

/** path (relative to src/) -> rule ids it may break, and why */
const EXEMPT: Record<string, { rules: string[]; why: string }> = {
  'common/read-only/install.ts': {
    rules: ['ioredis'],
    why: 'loads every ioredis copy to wrap Redis.prototype.sendCommand (read-only guard); connects nothing',
  },
  'common/utils/poller-logs.ts': {
    rules: ['fetch'],
    why: 'one JSON-RPC batch POST per poller range via ethers fetchJson with an explicit per-call timeout (timeoutMs, default 30 s) inside an outer deadline (rpcRequest); poller process only, never a request path',
  },
};

type Rule = { id: string; what: string; test: (text: string, file: string) => boolean };

const RULES: Rule[] = [
  {
    id: 'ioredis',
    what: 'an ioredis client (new Redis / IORedis, ioredis or cache-manager-ioredis loaded)',
    test: (t) =>
      /\bnew\s+(IO)?Redis\s*\(/.test(t) ||
      /from\s+['"](ioredis|cache-manager-ioredis)['"]/.test(t) ||
      /require\(\s*['"](ioredis|cache-manager-ioredis)['"]\s*\)/.test(t) ||
      /\(\s*['"]ioredis['"]\s*\)/.test(t),
  },
  {
    id: 'bull',
    what: 'Bull connection options (BullModule.forRoot* without bullRedisOptions, redis / createClient in registerQueue, new Bull / new Queue)',
    test: (t, f) =>
      (/BullModule\.forRoot/.test(t) && !(f === 'core/core.module.ts' && /bullRedisOptions\(/.test(t))) ||
      /registerQueue\([\s\S]*?\b(redis|createClient)\s*:/.test(t) ||
      /\bnew\s+(Bull|Queue)\s*\(/.test(t),
  },
  {
    id: 'health-redis',
    what: 'a terminus Redis ping without healthRedisPingOptions',
    test: (t) => /Transport\.REDIS/.test(t) && !/healthRedisPingOptions\(/.test(t),
  },
  {
    id: 'throttler-redis',
    what: 'a Redis throttler storage',
    test: (t) => /ThrottlerStorageRedis/.test(t),
  },
  {
    id: 'sequelize',
    what: 'a Sequelize connection (new Sequelize, SequelizeModule.forRoot* without sequelizeOptions)',
    test: (t, f) =>
      /\bnew\s+Sequelize\s*\(/.test(t) ||
      (/SequelizeModule\.forRoot/.test(t) && !(f === 'core/core.module.ts' && /sequelizeOptions\(/.test(t))),
  },
  {
    id: 'rpc',
    what: 'an RPC client (ethers *Provider, getDefaultProvider, viem createPublicClient / createWalletClient / http() / webSocket() transport)',
    test: (t) =>
      /\bnew\s+[\w.]*(JsonRpc|StaticJsonRpc|JsonRpcBatch|WebSocket|Infura|Alchemy|Fallback|Ankr|Etherscan|Cloudflare)Provider\s*\(/.test(t) ||
      /\bgetDefaultProvider\s*\(/.test(t) ||
      /\bcreate(Public|Wallet|Test)Client\s*\(/.test(t) ||
      /\btransport\s*:\s*(http|webSocket|fallback)\s*\(/.test(t),
  },
  {
    id: 'http',
    what: 'an HTTP client (axios.create / axios.<verb> / axios(), an unconfigured HttpModule)',
    test: (t) =>
      /\baxios\s*\.\s*(create|get|post|put|patch|delete|head|request)\s*\(/.test(t) ||
      /\baxios\s*\(/.test(t) ||
      /\bHttpModule\b/.test(t),
  },
  {
    id: 'fetch',
    what: 'a global fetch( / fetchJson( (no deadline of ours)',
    test: (t) => /(^|[^\w.$])fetch\s*\(/m.test(t) || /\bfetchJson\s*\(/.test(t),
  },
];

const sourceFiles = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === 'node_modules' ? [] : sourceFiles(p);
    return /\.ts$/.test(e.name) && !/\.(spec|dbtest|test)\.ts$/.test(e.name) && !/\.d\.ts$/.test(e.name) ? [p] : [];
  });

/** comments out: a commented-out client is not a client */
const code = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');

export const violations = (root = ROOT) => {
  const found: { file: string; rule: string }[] = [];
  for (const abs of sourceFiles(root)) {
    const file = path.relative(root, abs).split(path.sep).join('/');
    if (file.startsWith(FACTORIES) || file.startsWith('scripts/') || file.startsWith('test-support/')) continue;
    const text = code(fs.readFileSync(abs, 'utf8'));
    for (const rule of RULES) {
      if (!rule.test(text, file)) continue;
      if (EXEMPT[file]?.rules.includes(rule.id)) continue;
      found.push({ file, rule: rule.id });
    }
  }
  return found;
};

describe('A1 guard: outbound clients are built in core/clients only', () => {
  it('no client is constructed outside the factories', () => {
    const found = violations();
    if (process.env.A1_GUARD_ROOT) {
      // recording mode: print what an other tree breaks
      // eslint-disable-next-line no-console
      console.log(JSON.stringify(found, null, 1));
    }
    expect(found).toEqual([]);
  });

  it('every exemption is still needed (no stale entries)', () => {
    if (process.env.A1_GUARD_ROOT) return;
    for (const [file, { rules }] of Object.entries(EXEMPT)) {
      const abs = path.join(ROOT, file);
      expect(fs.existsSync(abs)).toBe(true);
      const text = code(fs.readFileSync(abs, 'utf8'));
      for (const id of rules) {
        expect({ file, id, hit: RULES.find((r) => r.id === id)!.test(text, file) }).toEqual({ file, id, hit: true });
      }
    }
  });

  it('the guard sees each kind of client (self-test on samples)', () => {
    const samples: [string, string][] = [
      ['ioredis', "const r = new Redis({ host })"],
      ['ioredis', "import * as redisStore from 'cache-manager-ioredis';"],
      ['bull', "BullModule.forRootAsync({ useFactory: () => ({ redis: { host } }) })"],
      ['bull', "BullModule.registerQueue({ name: 'x', redis: { host } })"],
      ['health-redis', 'pingCheck("redis", { transport: Transport.REDIS, options: { host } })'],
      ['sequelize', 'const s = new Sequelize({ dialect })'],
      ['rpc', 'new ethers.providers.StaticJsonRpcProvider(url, 1)'],
      ['rpc', 'new ethersV6.JsonRpcProvider(url)'],
      ['rpc', 'createPublicClient({ transport: http() })'],
      ['http', "axios.get('https://x')"],
      ['http', 'imports: [HttpModule]'],
      ['fetch', "await fetch('https://x')"],
    ];
    for (const [id, sample] of samples) {
      expect({ id, sample, hit: RULES.find((r) => r.id === id)!.test(sample, 'x.ts') }).toEqual({ id, sample, hit: true });
    }
    // not clients
    expect(RULES.find((r) => r.id === 'fetch')!.test('await safeFetchJson(url); this._fetch(u); x.fetch(1)', 'x.ts')).toBe(false);
    expect(RULES.find((r) => r.id === 'rpc')!.test('new ethers.utils.Interface(ABI); new ethers.Contract(a, b, p)', 'x.ts')).toBe(false);
  });
});
