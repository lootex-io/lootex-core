import * as http from 'http';
import { AddressInfo } from 'net';
import {
  decodeDataUri,
  isBlockedAddress,
  isBlockedByPolicy,
  safeFetch,
  safeFetchContentType,
  safeFetchJson,
  SafeFetchError,
  toGatewayUrl,
} from './safe-fetch';

declare const describe: any, it: any, expect: any, beforeAll: any, afterAll: any;

const code = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
    return 'resolved';
  } catch (e) {
    return e instanceof SafeFetchError ? e.code : `other: ${e?.message}`;
  }
};

describe('isBlockedAddress', () => {
  it.each([
    '127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1',
    '169.254.169.254', '100.64.0.1', '100.100.100.200', '0.0.0.0', '0.1.2.3',
    '224.0.0.1', '255.255.255.255', '192.0.0.192', '198.18.0.1',
    '::1', '::', 'fc00::1', 'fd00:ec2::254', 'fe80::1', 'ff02::1',
    '::ffff:127.0.0.1', '::ffff:169.254.169.254', '::ffff:7f00:1', '::127.0.0.1',
    '64:ff9b::a9fe:a9fe', '64:ff9b::10.0.0.1', '2002:7f00:1::', '2001:db8::1',
    'not-an-ip',
  ])('blocks %s', (ip: string) => {
    expect(isBlockedAddress(ip)).toBe(true);
  });

  it.each([
    '8.8.8.8', '1.1.1.1', '172.32.0.1', '100.128.0.1', '2606:4700:4700::1111',
    '::ffff:8.8.8.8', '64:ff9b::808:808',
  ])('allows public %s', (ip: string) => {
    expect(isBlockedAddress(ip)).toBe(false);
  });
});

describe('toGatewayUrl', () => {
  it('rewrites ipfs://, ipfs://ipfs/, /ipfs/ paths and ar://', () => {
    const g = 'https://gw.example/ipfs/';
    expect(toGatewayUrl('ipfs://QmA/1.json', g)).toBe('https://gw.example/ipfs/QmA/1.json');
    expect(toGatewayUrl('ipfs://ipfs/QmA', g)).toBe('https://gw.example/ipfs/QmA');
    expect(toGatewayUrl('http://10.0.0.1/ipfs/QmA', g)).toBe('https://gw.example/ipfs/QmA');
    expect(toGatewayUrl('ar://abc', g, 'https://ar.example/')).toBe('https://ar.example/abc');
    expect(toGatewayUrl('https://x.example/a.json', g)).toBe('https://x.example/a.json');
  });

  // S9: an untrusted ipfs/arweave path must not climb out of the gateway's
  // /ipfs/ prefix (e.g. onto the gateway's /api/v0/ admin API)
  const throwsBadUrl = (f: () => unknown): string => {
    try {
      return `returned ${String(f())}`;
    } catch (e) {
      return e instanceof SafeFetchError ? e.code : `other: ${e?.message}`;
    }
  };
  const g = 'https://gw.example/ipfs/';
  const a = 'https://ar.example/';
  it.each([
    'ipfs://../api/v0/shutdown',
    'ipfs://Qm123/../../api/v0/config',
    'ipfs://ipfs/../x',
    'ipfs://%2e%2e/api/v0/x',
    'ipfs://%2E%2E/api/v0/x',
    'ipfs://%2E./api',
    'ipfs://.%2e/api',
    'ipfs://..%2fapi/v0',
    'ipfs://Qm123/..%2F..%2Fapi',
    'ipfs://%252e%252e/api',
    'ipfs://Qm123\\..\\..\\api',
    'ipfs://Qm123/%5c..%5capi',
    'ar://../x',
    'ar://abc/../../x',
    'ar://%2e%2e/x',
    'https://evil.example/ipfs/../../api/v0/x',
    'https://evil.example/ipfs/Qm1/%2e%2e/%2e%2e/api',
  ])('refuses the traversal %s', (uri: string) => {
    expect(throwsBadUrl(() => toGatewayUrl(uri, g, a))).toBe('BAD_URL');
  });

  it.each([
    ['ipfs://QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG/1.json', 'https://gw.example/ipfs/QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG/1.json'],
    ['ipfs://bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi/a/b/c.png', 'https://gw.example/ipfs/bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi/a/b/c.png'],
    ['ipfs://QmA/my..file.json', 'https://gw.example/ipfs/QmA/my..file.json'],
    ['ipfs://QmA/x%20y.json', 'https://gw.example/ipfs/QmA/x%20y.json'],
    ['ar://abc_DEF-123/0', 'https://ar.example/abc_DEF-123/0'],
  ])('keeps the valid %s', (uri: string, want: string) => {
    expect(toGatewayUrl(uri, g, a)).toBe(want);
  });
});

describe('data: URIs (decoded locally, capped)', () => {
  it('decodes base64 and utf8 forms', async () => {
    const json = '{"name":"a"}';
    expect(
      await safeFetchJson(`data:application/json;base64,${Buffer.from(json).toString('base64')}`),
    ).toEqual({ name: 'a' });
    expect(await safeFetchJson(`data:application/json;utf8,${json}`)).toEqual({ name: 'a' });
    expect(await safeFetchJson(`data:application/json,${encodeURIComponent(json)}`)).toEqual({ name: 'a' });
  });

  it('refuses a data: URI over the cap', async () => {
    const big = Buffer.alloc(5000, 'a').toString('base64');
    expect(await code(safeFetch(`data:text/plain;base64,${big}`, { maxBytes: 1000 }))).toBe('TOO_LARGE');
    expect(() => decodeDataUri(`data:text/plain,${'a'.repeat(2000)}`, 1000)).toThrow(SafeFetchError);
  });
});

describe('scheme and address policy', () => {
  const publicResolver = async () => [{ address: '93.184.216.34', family: 4 }];

  it.each(['file:///etc/passwd', 'gopher://x/', 'ftp://x/', 'http://example.com/a.json', 'javascript:alert(1)'])(
    'refuses %s',
    async (url: string) => {
      expect(await code(safeFetch(url, { resolver: publicResolver }))).toBe('BLOCKED_SCHEME');
    },
  );

  it.each([
    'https://127.0.0.1/', 'https://169.254.169.254/latest/meta-data/', 'https://[::1]/',
    'https://[::ffff:127.0.0.1]/', 'https://[fd00:ec2::254]/', 'https://[fe80::1]/',
    'https://2130706433/', 'https://0x7f.1/', 'https://10.0.0.1/',
  ])('refuses the literal %s', async (url: string) => {
    expect(await code(safeFetch(url))).toBe('BLOCKED_ADDRESS');
  });

  it.each([
    ['127.0.0.1', 4], ['169.254.169.254', 4], ['192.168.0.10', 4], ['::1', 6],
    ['::ffff:10.0.0.1', 6], ['fc00::5', 6],
  ])('refuses a host name resolving to %s', async (address: string, family: number) => {
    const resolver = async () => [{ address, family }];
    expect(await code(safeFetch('https://evil.example/m.json', { resolver }))).toBe('BLOCKED_ADDRESS');
  });

  it('refuses a host name when any of its addresses is private', async () => {
    const resolver = async () => [
      { address: '93.184.216.34', family: 4 },
      { address: '10.0.0.1', family: 4 },
    ];
    expect(await code(safeFetch('https://mixed.example/', { resolver }))).toBe('BLOCKED_ADDRESS');
  });

  it('refuses credentials in the URL', async () => {
    expect(await code(safeFetch('https://u:p@x.example/', { resolver: publicResolver }))).toBe('BAD_URL');
  });
});

describe('against a local server', () => {
  let server: http.Server;
  let port: number;
  let base: string;
  const hits: string[] = [];
  const trickle: { opened?: number; closed?: number } = {};
  // the local server is on 127.0.0.1: tests reach it through a host name
  // that is explicitly allowed, everything else stays filtered
  const allowed = { allowHosts: ['allowed.test'], resolver: async () => [{ address: '127.0.0.1', family: 4 }] };

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      hits.push(req.url ?? '');
      const u = req.url ?? '';
      if (u === '/meta.json') {
        res.setHeader('content-type', 'application/json');
        return res.end('{"name":"ok"}');
      }
      if (u === '/to-loopback') {
        res.statusCode = 302;
        res.setHeader('location', `https://127.0.0.1:${port}/meta.json`);
        return res.end();
      }
      if (u === '/to-metadata') {
        res.statusCode = 301;
        res.setHeader('location', 'https://169.254.169.254/latest/meta-data/');
        return res.end();
      }
      if (u === '/to-rebind') {
        res.statusCode = 307;
        res.setHeader('location', `https://rebind.test:${port}/meta.json`);
        return res.end();
      }
      if (u === '/to-http') {
        res.statusCode = 302;
        res.setHeader('location', 'http://public.example/meta.json');
        return res.end();
      }
      if (u === '/to-file') {
        res.statusCode = 302;
        res.setHeader('location', 'file:///etc/passwd');
        return res.end();
      }
      if (u === '/relative') {
        res.statusCode = 302;
        res.setHeader('location', '/meta.json');
        return res.end();
      }
      if (u.startsWith('/loop')) {
        res.statusCode = 302;
        res.setHeader('location', `/loop${u.length}`);
        return res.end();
      }
      if (u === '/big') {
        // no content-length: chunked, must be cut while streaming
        const chunk = Buffer.alloc(64 * 1024, 'a');
        let n = 0;
        const send = () => {
          while (n++ < 100) if (!res.write(chunk)) return res.once('drain', send);
          res.end();
        };
        return send();
      }
      if (u === '/big-declared') {
        res.setHeader('content-length', String(10 * 1024 * 1024));
        return res.end();
      }
      if (u === '/slow') return; // never answers
      if (u === '/trickle') {
        // never idle, never finished: one byte every 50 ms
        trickle.opened = Date.now();
        trickle.closed = undefined;
        res.setHeader('content-type', 'application/json');
        res.write('[');
        const t = setInterval(() => res.write(' '), 50);
        req.socket.on('close', () => {
          clearInterval(t);
          trickle.closed = Date.now();
        });
        return;
      }
      if (u.startsWith('/slow-hop')) {
        // each hop answers a redirect after 150 ms: slow, but never idle long
        const n = Number(u.slice('/slow-hop'.length) || 0);
        setTimeout(() => {
          res.statusCode = 302;
          res.setHeader('location', `/slow-hop${n + 1}`);
          res.end();
        }, 150);
        return;
      }
      if (u === '/to-traversal') {
        res.statusCode = 302;
        res.setHeader('location', 'ipfs://%2e%2e/api/v0/shutdown');
        return res.end();
      }
      if (u === '/bad-location') {
        res.statusCode = 302;
        res.setHeader('location', 'http://[::1');
        return res.end();
      }
      if (u === '/video') {
        res.setHeader('content-type', 'video/mp4');
        return res.end();
      }
      if (u.startsWith('/ipfs/')) {
        res.setHeader('content-type', 'application/json');
        return res.end(JSON.stringify({ cid: u.slice('/ipfs/'.length) }));
      }
      res.statusCode = 404;
      res.end();
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    port = (server.address() as AddressInfo).port;
    base = `http://allowed.test:${port}`;
  });
  afterAll(
    () =>
      new Promise((r) => {
        // a leaked trickle socket (the bug) must not hang the suite
        server.closeAllConnections();
        server.close(r);
      }),
  );

  it('fetches JSON from an allowed host', async () => {
    expect(await safeFetchJson(`${base}/meta.json`, allowed)).toEqual({ name: 'ok' });
  });

  it('follows a relative redirect on the same allowed host', async () => {
    expect(await safeFetchJson(`${base}/relative`, allowed)).toEqual({ name: 'ok' });
  });

  it('refuses a redirect to 127.0.0.1 (checked before connecting)', async () => {
    hits.length = 0;
    expect(await code(safeFetch(`${base}/to-loopback`, allowed))).toBe('BLOCKED_ADDRESS');
    expect(hits).toEqual(['/to-loopback']);
  });

  it('refuses a redirect to the cloud metadata address', async () => {
    expect(await code(safeFetch(`${base}/to-metadata`, allowed))).toBe('BLOCKED_ADDRESS');
  });

  it('refuses a redirect to a host name that resolves to a private address', async () => {
    const resolver = async (h: string) => [
      { address: h === 'allowed.test' ? '127.0.0.1' : '10.0.0.7', family: 4 },
    ];
    expect(
      await code(safeFetch(`${base}/to-rebind`, { allowHosts: ['allowed.test'], resolver })),
    ).toBe('BLOCKED_ADDRESS');
  });

  it('refuses a redirect to plain http:', async () => {
    expect(await code(safeFetch(`${base}/to-http`, allowed))).toBe('BLOCKED_SCHEME');
  });

  it('refuses a redirect to file:', async () => {
    expect(await code(safeFetch(`${base}/to-file`, allowed))).toBe('BLOCKED_SCHEME');
  });

  it('stops after maxRedirects', async () => {
    expect(await code(safeFetch(`${base}/loop`, { ...allowed, maxRedirects: 3 }))).toBe('TOO_MANY_REDIRECTS');
  });

  it('cuts off an oversized body', async () => {
    expect(await code(safeFetch(`${base}/big`, { ...allowed, maxBytes: 100_000 }))).toBe('TOO_LARGE');
    expect(await code(safeFetch(`${base}/big-declared`, allowed))).toBe('TOO_LARGE');
  });

  it('times out', async () => {
    const started = Date.now();
    expect(await code(safeFetch(`${base}/slow`, { ...allowed, timeoutMs: 300 }))).toBe('TIMEOUT');
    expect(Date.now() - started).toBeLessThan(3000);
  });

  // S8: the deadline must close the connection, not only reject the promise;
  // a body that trickles one byte every 50 ms never trips an idle timeout
  it('destroys the socket at the deadline when the body trickles', async () => {
    const started = Date.now();
    expect(await code(safeFetch(`${base}/trickle`, { ...allowed, timeoutMs: 400 }))).toBe('TIMEOUT');
    expect(Date.now() - started).toBeLessThan(1500);
    const until = Date.now() + 1500;
    while (trickle.closed === undefined && Date.now() < until)
      await new Promise((r) => setTimeout(r, 20));
    // the server saw the socket close shortly after the 400 ms deadline
    expect(trickle.closed).toBeDefined();
    expect((trickle.closed as number) - started).toBeLessThan(400 + 500);
  });

  it('one budget covers all redirect hops (slow but never idle)', async () => {
    const started = Date.now();
    expect(
      await code(safeFetch(`${base}/slow-hop0`, { ...allowed, timeoutMs: 400, maxRedirects: 50 })),
    ).toBe('TIMEOUT');
    expect(Date.now() - started).toBeLessThan(400 + 300);
  });

  it('a malformed Location is BAD_URL (a policy refusal, not a raw TypeError)', async () => {
    let err: unknown;
    try {
      await safeFetch(`${base}/bad-location`, allowed);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(SafeFetchError);
    expect((err as SafeFetchError).code).toBe('BAD_URL');
    expect(isBlockedByPolicy(err)).toBe(true);
  });

  it('a traversal in an ipfs:// URL never reaches the gateway', async () => {
    hits.length = 0;
    expect(
      await code(safeFetch('ipfs://../api/v0/shutdown', { ...allowed, ipfsGateway: `${base}/ipfs/` })),
    ).toBe('BAD_URL');
    expect(hits).toEqual([]);
  });

  it('a redirect to a gateway path with a traversal is refused', async () => {
    hits.length = 0;
    expect(
      await code(
        safeFetch(`${base}/to-traversal`, { ...allowed, ipfsGateway: `${base}/ipfs/` }),
      ),
    ).toBe('BAD_URL');
    expect(hits).toEqual(['/to-traversal']);
  });

  it('times out a slow resolver', async () => {
    const resolver = () => new Promise<never>(() => undefined);
    expect(await code(safeFetch('https://dns-hang.example/', { resolver, timeoutMs: 200 }))).toBe('TIMEOUT');
  });

  it('pins the checked address: the socket goes where the resolver said, once', async () => {
    let calls = 0;
    const resolver = async () => {
      calls++;
      // a rebinding DNS would answer 10.0.0.1 the second time; there is none
      return calls === 1 ? [{ address: '127.0.0.1', family: 4 }] : [{ address: '10.0.0.1', family: 4 }];
    };
    expect(await safeFetchJson(`${base}/meta.json`, { allowHosts: ['allowed.test'], resolver })).toEqual({ name: 'ok' });
    expect(calls).toBe(1);
  });

  it('rewrites ipfs:// to the configured gateway', async () => {
    expect(
      await safeFetchJson('ipfs://QmTest/1.json', { ...allowed, ipfsGateway: `${base}/ipfs/` }),
    ).toEqual({ cid: 'QmTest/1.json' });
  });

  it('HEAD returns the content type only', async () => {
    expect(await safeFetchContentType(`${base}/video`, allowed)).toBe('video/mp4');
  });

  it('a non-2xx status is an HTTP_STATUS error with the status', async () => {
    try {
      await safeFetch(`${base}/missing`, allowed);
      throw new Error('resolved');
    } catch (e) {
      expect(e).toBeInstanceOf(SafeFetchError);
      expect(e.code).toBe('HTTP_STATUS');
      expect(e.status).toBe(404);
    }
  });
});
