/**
 * The only way the server fetches a URL that came from a contract (tokenURI,
 * uri(id)) or from metadata (image, animation_url). Such a URL is attacker
 * controlled: without this module a tokenURI of http://169.254.169.254/… or
 * http://postgres:5432 made the server read cloud credentials or probe the
 * internal network (review finding R9). Lint rule R8 in apps/server/.eslintrc.cjs
 * forbids raw axios / fetch / HttpService calls outside this module.
 *
 * What it does, on every request and every redirect hop:
 *   - schemes: https: only. ipfs:// and any URL whose path contains /ipfs/ are
 *     rewritten to the IPFS gateway; ar:// to the Arweave gateway; data: URIs
 *     are decoded locally (size capped, no network). http: and every other
 *     scheme are refused, except for a host in `allowHosts` (tests only).
 *   - the host is resolved and EVERY address must be public: loopback, private,
 *     link-local (cloud metadata 169.254.169.254, fd00:ec2::254), CGNAT
 *     (100.100.100.200), 0/8, multicast, reserved, documentation, ::, ::1,
 *     fc00::/7, fe80::/10, IPv4-mapped / NAT64 / 6to4 forms of a blocked IPv4
 *     are refused.
 *   - the connection goes to the checked address (custom `lookup`), so a
 *     second DNS answer (rebinding) cannot change it; TLS still verifies the
 *     certificate against the host name.
 *   - redirects are followed by hand (at most `maxRedirects`), re-checked.
 *   - one deadline (`timeoutMs`) covers DNS, connect, redirects and body;
 *     the body is cut off at `maxBytes`.
 *   - no cookies, no credentials, no proxy, no keep-alive, no compression.
 *
 * Failures are SafeFetchError with a `code`; callers treat any error as
 * "metadata unavailable", as they did before.
 */
import * as dns from 'dns';
import * as http from 'http';
import * as https from 'https';
import * as net from 'net';

export const DEFAULT_IPFS_GATEWAY = 'https://ipfs.io/ipfs/';
export const DEFAULT_ARWEAVE_GATEWAY = 'https://arweave.net/';
export const DEFAULT_TIMEOUT_MS = 10_000;
/** JSON metadata larger than this is not metadata */
export const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;
export const DEFAULT_MAX_REDIRECTS = 3;

export type SafeFetchErrorCode =
  | 'BAD_URL'
  | 'BLOCKED_SCHEME'
  | 'BLOCKED_ADDRESS'
  | 'DNS'
  | 'TIMEOUT'
  | 'TOO_LARGE'
  | 'TOO_MANY_REDIRECTS'
  | 'HTTP_STATUS'
  | 'BAD_DATA_URI'
  | 'NETWORK';

export class SafeFetchError extends Error {
  constructor(
    readonly code: SafeFetchErrorCode,
    message: string,
    /** HTTP status for code HTTP_STATUS */
    readonly status?: number,
  ) {
    super(`${code}: ${message}`);
    this.name = 'SafeFetchError';
  }
}

/** True when the request was refused by policy (retrying cannot help). */
export const isBlockedByPolicy = (e: unknown): boolean =>
  e instanceof SafeFetchError &&
  ['BAD_URL', 'BLOCKED_SCHEME', 'BLOCKED_ADDRESS', 'BAD_DATA_URI'].includes(
    e.code,
  );

export type Resolver = (
  hostname: string,
) => Promise<{ address: string; family: number }[]>;

export interface SafeFetchOptions {
  method?: 'GET' | 'HEAD';
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
  /** Accept header */
  accept?: string;
  /** gateway for ipfs:// and /ipfs/ paths, ends with /ipfs/ */
  ipfsGateway?: string;
  arweaveGateway?: string;
  /**
   * Hosts (names or IP literals, lower case, no port) exempt from the address
   * filter and allowed over http:. Empty in production; tests use it to reach
   * their local server.
   */
  allowHosts?: string[];
  /** DNS resolver; tests inject one so they need no DNS */
  resolver?: Resolver;
}

export interface SafeFetchResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
  /** the URL that answered (after rewrites and redirects) */
  url: string;
}

// ---------------------------------------------------------------- addresses

const BLOCKED_V4: [string, number][] = [
  ['0.0.0.0', 8], // "this" network
  ['10.0.0.0', 8], // private
  ['100.64.0.0', 10], // CGNAT (Alibaba metadata 100.100.100.200)
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local (AWS/GCP/Azure metadata 169.254.169.254)
  ['172.16.0.0', 12], // private
  ['192.0.0.0', 24], // IETF protocol assignments (Oracle metadata 192.0.0.192)
  ['192.0.2.0', 24], // documentation
  ['192.88.99.0', 24], // 6to4 relay anycast
  ['192.168.0.0', 16], // private
  ['198.18.0.0', 15], // benchmarking
  ['198.51.100.0', 24], // documentation
  ['203.0.113.0', 24], // documentation
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved + broadcast
];

const v4ToInt = (ip: string): number =>
  ip.split('.').reduce((acc, o) => (acc << 8) + Number(o), 0) >>> 0;

const isBlockedV4 = (ip: string): boolean => {
  const n = v4ToInt(ip);
  return BLOCKED_V4.some(([base, bits]) => {
    const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
    return (n & mask) >>> 0 === (v4ToInt(base) & mask) >>> 0;
  });
};

/** 16 bytes of an IPv6 address (with optional embedded dotted quad). */
const v6ToBytes = (ip: string): number[] => {
  let addr = ip.split('%')[0];
  const tail: number[] = [];
  const lastColon = addr.lastIndexOf(':');
  if (addr.slice(lastColon + 1).includes('.')) {
    const v4 = addr.slice(lastColon + 1);
    const n = v4ToInt(v4);
    tail.push((n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff);
    addr = addr.slice(0, lastColon + 1) + '0:0';
  }
  const [head, rest] = addr.includes('::') ? addr.split('::') : [addr, null];
  const h = head ? head.split(':') : [];
  const r = rest ? rest.split(':') : [];
  const groups =
    rest === null ? h : [...h, ...Array(8 - h.length - r.length).fill('0'), ...r];
  const bytes = groups.flatMap((g) => {
    const v = parseInt(g || '0', 16);
    return [(v >> 8) & 0xff, v & 0xff];
  });
  if (tail.length) bytes.splice(12, 4, ...tail);
  return bytes;
};

const bytesToV4 = (b: number[]): string => b.join('.');

const isBlockedV6 = (ip: string): boolean => {
  const b = v6ToBytes(ip);
  const zero = (from: number, to: number) =>
    b.slice(from, to).every((x) => x === 0);
  // ::ffff:a.b.c.d IPv4-mapped: judge the IPv4 address
  if (zero(0, 10) && b[10] === 0xff && b[11] === 0xff)
    return isBlockedV4(bytesToV4(b.slice(12)));
  // ::, ::1 and the deprecated IPv4-compatible ::a.b.c.d
  if (zero(0, 12)) return true;
  // 64:ff9b::/96 NAT64: judge the IPv4 address
  if (b[0] === 0 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b) {
    return zero(4, 12) ? isBlockedV4(bytesToV4(b.slice(12))) : true; // 64:ff9b:1::/48 local-use
  }
  // 2002::/16 6to4: judge the embedded IPv4 address
  if (b[0] === 0x20 && b[1] === 0x02)
    return isBlockedV4(bytesToV4(b.slice(2, 6)));
  // 2001::/32 Teredo (obfuscated IPv4), 2001:db8::/32 documentation
  if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0 && b[3] === 0) return true;
  if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0x0d && b[3] === 0xb8)
    return true;
  // only global unicast 2000::/3 is public; this refuses fc00::/7 (unique
  // local, AWS fd00:ec2::254), fe80::/10 link-local, ff00::/8 multicast, 100::/64 …
  return (b[0] & 0xe0) !== 0x20;
};

/** True when the server must not connect to this IP address. */
export const isBlockedAddress = (ip: string): boolean => {
  const kind = net.isIP(ip);
  if (kind === 4) return isBlockedV4(ip);
  if (kind === 6) return isBlockedV6(ip);
  return true;
};

// ---------------------------------------------------------------- URLs

/**
 * True when an untrusted path could climb out of the directory it is appended
 * to: a `.` or `..` segment in any percent-decoding depth (`%2e%2e`, `.%2e`,
 * `%252e%252e`, `..%2f`), or a backslash (WHATWG URL parsing treats `\` as `/`
 * in http(s) URLs).
 */
const hasTraversal = (path: string): boolean => {
  let p = path;
  // decode until stable (bounded: each round shortens a %xx sequence)
  for (let i = 0; i < 5; i++) {
    if (p.includes('\\')) return true;
    const segments = p.split(/[/?#]/);
    if (segments.some((s) => s === '.' || s === '..')) return true;
    let next: string;
    try {
      next = decodeURIComponent(p);
    } catch {
      return true; // malformed escapes: not a path a gateway should get
    }
    if (next === p) return false;
    p = next;
  }
  return true; // still changing after 5 decodes: deliberate obfuscation
};

/**
 * gateway + untrusted path, refused (BAD_URL) unless the URL the parser
 * produces is still on the gateway's host and under its path prefix.
 */
const underGateway = (gateway: string, rest: string): string => {
  if (hasTraversal(rest))
    throw new SafeFetchError('BAD_URL', `path traversal in ${rest.slice(0, 200)}`);
  const joined = gateway + rest;
  let g: URL;
  let j: URL;
  try {
    g = new URL(gateway);
    j = new URL(joined);
  } catch {
    throw new SafeFetchError('BAD_URL', `cannot parse ${joined.slice(0, 200)}`);
  }
  const prefix = g.pathname.endsWith('/') ? g.pathname : `${g.pathname}/`;
  if (j.origin !== g.origin || !(j.pathname + '/').startsWith(prefix))
    throw new SafeFetchError('BAD_URL', `${joined.slice(0, 200)} leaves the gateway`);
  return joined;
};

/**
 * ipfs://…, ar://… and …/ipfs/… to the gateways; anything else unchanged.
 * The path after the gateway prefix is untrusted: a `..` (in any encoding)
 * would reach other endpoints of the operator's gateway (e.g. /api/v0/), so it
 * is refused with SafeFetchError BAD_URL.
 */
export const toGatewayUrl = (
  uri: string,
  ipfsGateway = DEFAULT_IPFS_GATEWAY,
  arweaveGateway = DEFAULT_ARWEAVE_GATEWAY,
): string => {
  const u = uri.trim();
  if (/^ipfs:\/\//i.test(u))
    return underGateway(ipfsGateway, u.replace(/^ipfs:\/\/(ipfs\/)?/i, ''));
  if (/^ar:\/\//i.test(u))
    return underGateway(arweaveGateway, u.replace(/^ar:\/\//i, ''));
  if (/^https?:\/\//i.test(u)) {
    const i = u.indexOf('/ipfs/', u.indexOf('//') + 2);
    if (i >= 0 && !u.startsWith(ipfsGateway))
      return underGateway(ipfsGateway, u.substring(i + '/ipfs/'.length));
    if (i >= 0 && hasTraversal(u.substring(i + '/ipfs/'.length)))
      throw new SafeFetchError('BAD_URL', `path traversal in ${u.slice(0, 200)}`);
  }
  return u;
};

/** Decodes a data: URI locally. Refuses more than maxBytes. */
export const decodeDataUri = (
  uri: string,
  maxBytes = DEFAULT_MAX_BYTES,
): { mimeType: string; body: Buffer } => {
  const m = /^data:([^,]*),/i.exec(uri);
  if (!m) throw new SafeFetchError('BAD_DATA_URI', 'not a data: URI');
  const meta = m[1].split(';');
  const isBase64 = meta.slice(1).some((p) => p.toLowerCase() === 'base64');
  const payload = uri.slice(m[0].length);
  // base64 decodes to 3/4 of its length; check before allocating
  const estimate = isBase64 ? Math.floor((payload.length * 3) / 4) : payload.length;
  if (estimate > maxBytes + 3)
    throw new SafeFetchError('TOO_LARGE', `data: URI over ${maxBytes} bytes`);
  let body: Buffer;
  if (isBase64) {
    body = Buffer.from(payload, 'base64');
  } else {
    let text = payload;
    try {
      text = decodeURIComponent(payload);
    } catch {
      // not percent-encoded (a raw JSON with a literal %): use it as it is
    }
    body = Buffer.from(text, 'utf-8');
  }
  if (body.length > maxBytes)
    throw new SafeFetchError('TOO_LARGE', `data: URI over ${maxBytes} bytes`);
  return { mimeType: (meta[0] || 'text/plain').toLowerCase(), body };
};

const defaultResolver: Resolver = (hostname) =>
  dns.promises.lookup(hostname, { all: true, verbatim: true });

const normHost = (hostname: string) =>
  hostname.replace(/^\[|\]$/g, '').toLowerCase();

/** Checks scheme and host of one hop; returns the address to connect to. */
const checkHop = async (
  url: URL,
  opts: Required<Pick<SafeFetchOptions, 'allowHosts' | 'resolver'>>,
): Promise<{ address: string; family: number }> => {
  const host = normHost(url.hostname);
  const allowed = opts.allowHosts.map((h) => h.toLowerCase()).includes(host);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && allowed))
    throw new SafeFetchError('BLOCKED_SCHEME', `scheme ${url.protocol} refused`);
  if (url.username || url.password)
    throw new SafeFetchError('BAD_URL', 'credentials in URL refused');

  let addresses: { address: string; family: number }[];
  if (net.isIP(host)) {
    addresses = [{ address: host, family: net.isIP(host) }];
  } else {
    try {
      addresses = await opts.resolver(host);
    } catch (e) {
      throw new SafeFetchError('DNS', `cannot resolve ${host}: ${e?.message}`);
    }
  }
  if (!addresses.length)
    throw new SafeFetchError('DNS', `no address for ${host}`);
  if (!allowed) {
    const bad = addresses.find((a) => isBlockedAddress(a.address));
    if (bad)
      throw new SafeFetchError(
        'BLOCKED_ADDRESS',
        `${host} resolves to non-public address ${bad.address}`,
      );
  }
  return addresses[0];
};

const REDIRECT = new Set([301, 302, 303, 307, 308]);

/**
 * Fetches a contract- or metadata-supplied URL under the rules at the top of
 * this file. Resolves with any 2xx response; other statuses reject with
 * HTTP_STATUS.
 */
export const safeFetch = async (
  rawUrl: string,
  options: SafeFetchOptions = {},
): Promise<SafeFetchResponse> => {
  const method = options.method ?? 'GET';
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  const ipfsGateway = options.ipfsGateway ?? DEFAULT_IPFS_GATEWAY;
  const arweaveGateway = options.arweaveGateway ?? DEFAULT_ARWEAVE_GATEWAY;
  const policy = {
    allowHosts: options.allowHosts ?? [],
    resolver: options.resolver ?? defaultResolver,
  };

  const trimmed = (rawUrl ?? '').trim();
  if (/^data:/i.test(trimmed)) {
    const { mimeType, body } = decodeDataUri(trimmed, maxBytes);
    return {
      status: 200,
      headers: { 'content-type': mimeType },
      body: method === 'HEAD' ? Buffer.alloc(0) : body,
      url: trimmed.slice(0, 64),
    };
  }

  const deadline = Date.now() + timeoutMs;
  const remaining = () => deadline - Date.now();
  const withDeadline = <T>(p: Promise<T>): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const t = setTimeout(
        () => reject(new SafeFetchError('TIMEOUT', `over ${timeoutMs} ms`)),
        Math.max(remaining(), 0),
      );
      p.then(
        (v) => {
          clearTimeout(t);
          resolve(v);
        },
        (e) => {
          clearTimeout(t);
          reject(e);
        },
      );
    });

  let current = toGatewayUrl(trimmed, ipfsGateway, arweaveGateway);
  for (let hop = 0; ; hop++) {
    const url = parseUrl(current);
    const target = await withDeadline(checkHop(url, policy));
    // requestOnce destroys its own socket at the deadline (a body that
    // trickles a byte at a time never trips an idle timeout); withDeadline
    // stays as the outer bound
    const res = await withDeadline(
      requestOnce(url, target, method, maxBytes, options.accept, deadline, timeoutMs),
    );
    if (REDIRECT.has(res.status) && res.headers.location) {
      if (hop >= maxRedirects)
        throw new SafeFetchError('TOO_MANY_REDIRECTS', `over ${maxRedirects}`);
      const next = parseUrl(res.headers.location, url).toString();
      if (/^data:/i.test(next))
        throw new SafeFetchError('BLOCKED_SCHEME', 'redirect to data: refused');
      current = toGatewayUrl(next, ipfsGateway, arweaveGateway);
      continue;
    }
    if (res.status < 200 || res.status >= 300)
      throw new SafeFetchError('HTTP_STATUS', `status ${res.status}`, res.status);
    return { ...res, url: url.toString() };
  }
};

/** new URL() that fails as a policy refusal (BAD_URL), never a raw TypeError. */
const parseUrl = (value: string, base?: URL): URL => {
  try {
    return new URL(value, base);
  } catch {
    throw new SafeFetchError('BAD_URL', `cannot parse ${String(value).slice(0, 200)}`);
  }
};

const requestOnce = (
  url: URL,
  target: { address: string; family: number },
  method: 'GET' | 'HEAD',
  maxBytes: number,
  accept: string | undefined,
  deadline: number,
  budgetMs: number,
): Promise<Omit<SafeFetchResponse, 'url'>> =>
  new Promise((resolve, reject) => {
    const timeoutMs = Math.max(deadline - Date.now(), 1);
    let settled = false;
    const done = (f: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(hard);
      f();
    };
    const mod = url.protocol === 'https:' ? https : http;
    const host = normHost(url.hostname);
    const req = mod.request(
      {
        protocol: url.protocol,
        host,
        port: url.port || undefined,
        path: url.pathname + url.search,
        method,
        // a fresh agent: no keep-alive, no global (proxy) agent
        agent: false,
        // connect to the address that was checked, whatever DNS says now
        lookup: ((_h: string, o: any, cb: any) => {
          const callback = typeof o === 'function' ? o : cb;
          if (o && typeof o === 'object' && o.all)
            callback(null, [{ address: target.address, family: target.family }]);
          else callback(null, target.address, target.family);
        }) as any,
        servername: net.isIP(host) ? undefined : host,
        timeout: timeoutMs,
        headers: {
          'User-Agent': 'nft-marketplace-metadata-fetcher',
          Accept: accept ?? '*/*',
          'Accept-Encoding': 'identity',
        },
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (method === 'HEAD' || (REDIRECT.has(status) && res.headers.location)) {
          res.resume();
          done(() => resolve({ status, headers: res.headers, body: Buffer.alloc(0) }));
          req.destroy();
          return;
        }
        const declared = Number(res.headers['content-length']);
        if (Number.isFinite(declared) && declared > maxBytes) {
          fail(new SafeFetchError('TOO_LARGE', `content-length ${declared} over ${maxBytes}`));
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (c: Buffer) => {
          size += c.length;
          if (size > maxBytes) {
            fail(new SafeFetchError('TOO_LARGE', `body over ${maxBytes} bytes`));
            return;
          }
          chunks.push(c);
        });
        res.on('end', () =>
          done(() => resolve({ status, headers: res.headers, body: Buffer.concat(chunks) })),
        );
        res.on('error', (e) => fail(new SafeFetchError('NETWORK', e.message)));
        // the socket went away before 'end': not a complete body
        res.on('aborted', () => fail(new SafeFetchError('NETWORK', 'connection closed mid-body')));
      },
    );
    /** settles once with `e` and closes the socket (no fd outlives the call) */
    const fail = (e: SafeFetchError) => {
      done(() => reject(e));
      req.destroy();
    };
    // the TOTAL deadline: fires even when bytes keep trickling in, unlike the
    // socket idle timeout below
    const hard = setTimeout(
      () => fail(new SafeFetchError('TIMEOUT', `over ${budgetMs} ms`)),
      timeoutMs,
    );
    req.on('timeout', () => fail(new SafeFetchError('TIMEOUT', `over ${budgetMs} ms`)));
    req.on('error', (e) => fail(new SafeFetchError('NETWORK', e.message)));
    req.end();
  });

/**
 * GET and parse JSON the way axios did (a body that is not JSON comes back as
 * the text), so the callers' handling of odd metadata does not change.
 */
export const safeFetchJson = async (
  url: string,
  options: SafeFetchOptions = {},
): Promise<any> => {
  const res = await safeFetch(url, {
    accept: 'application/json',
    ...options,
    method: 'GET',
  });
  const text = res.body.toString('utf-8');
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
};

/** HEAD for the content type only (animation_url). */
export const safeFetchContentType = async (
  url: string,
  options: SafeFetchOptions = {},
): Promise<string | undefined> => {
  const res = await safeFetch(url, { ...options, method: 'HEAD' });
  const type = res.headers['content-type'];
  return Array.isArray(type) ? type[0] : type;
};
