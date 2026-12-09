/**
 * Whose address the rate limiter counts a request under (decision of
 * 2026-12-08, confirmed by the product owner): Next.js server-side rendering
 * calls the API from the frontend server, so without help every visitor of a
 * rendered page shares the frontend server's bucket. The frontend server sends
 *
 *   X-Visitor-IP: <the visitor's address>
 *   X-SSR-Auth:   <SSR_FORWARD_SECRET>
 *
 * The visitor address is believed ONLY when the API has a usable
 * SSR_FORWARD_SECRET (≥ 32 characters, no placeholder) and X-SSR-Auth equals
 * it (constant-time comparison), and the address is a syntactically valid IPv4
 * / IPv6 address. Otherwise both headers are ignored and the request counts
 * under Express's `req.ip` (THROTTLER_TRUST_PROXY rules, T16).
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import { isUsableSsrForwardSecret } from '@/configuration/auth-secrets';

export const SSR_VISITOR_IP_HEADER = 'x-visitor-ip';
export const SSR_AUTH_HEADER = 'x-ssr-auth';

type TrackedRequest = {
  ip?: string;
  headers?: Record<string, string | string[] | undefined>;
};

/** One header value; a repeated header (array) counts as absent. */
const single = (request: TrackedRequest, name: string): string | undefined => {
  const value = request.headers?.[name];
  return typeof value === 'string' ? value : undefined;
};

const digest = (value: string) => createHash('sha256').update(value, 'utf8').digest();

/** Constant-time equality of two strings of any length (compares their SHA-256). */
export const secretMatches = (given: string, expected: string): boolean =>
  timingSafeEqual(digest(given), digest(expected));

/**
 * The visitor address in canonical form, or undefined when the text is not
 * exactly one IPv4 / IPv6 address (no port, no list, no zone, ≤ 45 chars).
 * An IPv6 address that carries an IPv4 address (see {@link embeddedIpv4})
 * counts as that IPv4 address.
 */
export const parseVisitorIp = (raw: string | undefined): string | undefined => {
  if (raw === undefined) return undefined;
  const value = raw.trim();
  // no zone id (`fe80::1%eth0`: isIP accepts it, it is no client address)
  if (value.length === 0 || value.length > 45 || value.includes('%')) {
    return undefined;
  }
  const kind = isIP(value);
  if (kind === 4) return value;
  if (kind === 6) return embeddedIpv4(value) ?? value.toLowerCase();
  return undefined;
};

/** The 8 hextets of a valid IPv6 address (numbers), or undefined. */
const ipv6Hextets = (value: string): number[] | undefined => {
  if (isIP(value) !== 6 || value.includes('%')) return undefined;
  let text = value.toLowerCase();
  // a trailing dotted IPv4 part is two hextets
  const v4 = /(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text);
  if (v4) {
    const [a, b, c, d] = v4.slice(1).map(Number);
    text =
      text.slice(0, v4.index) +
      `${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head, tail] = text.includes('::') ? text.split('::') : [text, undefined];
  const left = head ? head.split(':') : [];
  const right = tail === undefined ? [] : tail ? tail.split(':') : [];
  const missing = 8 - left.length - right.length;
  const parts = tail === undefined ? left : [...left, ...Array(missing).fill('0'), ...right];
  if (parts.length !== 8) return undefined;
  return parts.map((part) => parseInt(part, 16));
};

/**
 * The IPv4 address an IPv6 address carries, in dotted form, or undefined
 * (review 6, X14: by its 8 hextets, so every text form counts — dotted,
 * hex, compressed or fully expanded):
 *   - IPv4-mapped        ::ffff:a.b.c.d            (RFC 4291)
 *   - IPv4-translated    ::ffff:0:a.b.c.d          (RFC 6145, SIIT)
 *   - NAT64 well-known   64:ff9b::a.b.c.d          (RFC 6052 /96)
 * Not the local-use NAT64 prefix 64:ff9b:1::/48 (RFC 8215: the operator
 * chooses where the IPv4 address sits) nor the deprecated IPv4-compatible
 * ::a.b.c.d (it would make ::1 an IPv4 address); those count by /64.
 */
export const embeddedIpv4 = (ip: string): string | undefined => {
  const h = ipv6Hextets(ip);
  if (!h) return undefined;
  const zeros = (from: number, to: number) => h.slice(from, to).every((x) => x === 0);
  const mapped = zeros(0, 5) && h[5] === 0xffff;
  const translated = zeros(0, 4) && h[4] === 0xffff && h[5] === 0;
  const nat64 = h[0] === 0x64 && h[1] === 0xff9b && zeros(2, 6);
  if (!mapped && !translated && !nat64) return undefined;
  return [h[6] >> 8, h[6] & 0xff, h[7] >> 8, h[7] & 0xff].join('.');
};

/**
 * The rate-limit bucket of a client address (review 4, W8): an IPv4 address
 * as it is; an IPv6 address that carries an IPv4 address (mapped,
 * translated, NAT64: {@link embeddedIpv4}) as that IPv4 address; any other
 * IPv6 address as its /64 (a home or cloud client holds a whole /64 and
 * could otherwise take a fresh bucket per request). Anything that is not an
 * IP address is returned unchanged.
 */
export const throttleBucketOfIp = (ip: string): string => {
  if (isIP(ip) === 4) return ip;
  const hextets = ipv6Hextets(ip);
  if (!hextets) return ip;
  const v4 = embeddedIpv4(ip);
  if (v4) return v4;
  return `${hextets.slice(0, 4).map((h) => h.toString(16)).join(':')}::/64`;
};

/**
 * The rate-limit tracker of a request: the forwarded visitor address of an
 * authenticated SSR request, else `req.ip`.
 */
export const throttleTracker = (
  request: TrackedRequest,
  secret: string | undefined,
): string => {
  const own = throttleBucketOfIp(request.ip ?? '');
  if (!isUsableSsrForwardSecret(secret)) return own;
  const auth = single(request, SSR_AUTH_HEADER);
  if (auth === undefined || !secretMatches(auth, secret)) return own;
  const visitor = parseVisitorIp(single(request, SSR_VISITOR_IP_HEADER));
  return visitor === undefined ? own : throttleBucketOfIp(visitor);
};
