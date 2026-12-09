/**
 * Review 6, X14: an IPv6 address that carries an IPv4 address counts under
 * that IPv4 address, whatever its text form. Before, only the dotted
 * `::ffff:a.b.c.d` form was recognised:
 *   - `::ffff:c633:6407` (hex), `0:0:0:0:0:ffff:198.51.100.7` (expanded) and
 *     `::ffff:0:198.51.100.7` (SIIT) fell into the /64 `0:0:0:0::/64` —
 *     the bucket of `::1` and of every other such client;
 *   - every NAT64 address `64:ff9b::a.b.c.d` (RFC 6052 well-known prefix,
 *     what an IPv6-only edge in front of the API makes of each IPv4
 *     client) fell into `64:ff9b:0:0::/64`: all those clients shared one
 *     bucket.
 */
import { parseVisitorIp, throttleBucketOfIp, throttleTracker } from './ssr-visitor';

// @types/jest is not installed in this workspace; declare the globals used here.
declare const describe: any, it: any, expect: any;

const SECRET = 'a3f1c9e07b2d4c5e8f9a0b1c2d3e4f5a6b7c8d9e0f1a2b3c'; // 48 chars, test only

describe('X14: embedded IPv4 addresses', () => {
  it.each([
    ['::ffff:198.51.100.7', '198.51.100.7'],
    ['::ffff:c633:6407', '198.51.100.7'],
    ['::FFFF:C633:6407', '198.51.100.7'],
    ['0:0:0:0:0:ffff:c633:6407', '198.51.100.7'],
    ['0000:0000:0000:0000:0000:ffff:c633:6407', '198.51.100.7'],
    ['0:0:0:0:0:ffff:198.51.100.7', '198.51.100.7'],
    ['::ffff:0:198.51.100.7', '198.51.100.7'],
    ['::ffff:0:c633:6407', '198.51.100.7'],
    ['64:ff9b::198.51.100.7', '198.51.100.7'],
    ['64:ff9b::c633:6407', '198.51.100.7'],
    ['0064:ff9b:0000:0000:0000:0000:c633:6407', '198.51.100.7'],
  ])('%s counts as %s', (ip: string, v4: string) => {
    expect(throttleBucketOfIp(ip)).toBe(v4);
    expect(parseVisitorIp(ip)).toBe(v4);
  });

  it('two different NAT64 clients do not share a bucket', () => {
    expect(throttleBucketOfIp('64:ff9b::c633:6407')).not.toBe(throttleBucketOfIp('64:ff9b::cb00:7101'));
  });

  it('a hex-mapped client does not share the bucket of ::1', () => {
    expect(throttleBucketOfIp('::ffff:c633:6407')).not.toBe(throttleBucketOfIp('::1'));
  });

  it('the forwarded SSR visitor address is normalised the same way', () => {
    const req = (visitor: string) => ({ ip: '172.18.0.9', headers: { 'x-visitor-ip': visitor, 'x-ssr-auth': SECRET } });
    expect(throttleTracker(req('64:ff9b::c633:6407'), SECRET)).toBe('198.51.100.7');
    expect(throttleTracker(req('::ffff:c633:6407'), SECRET)).toBe('198.51.100.7');
  });

  it('other addresses keep their /64 (not mistaken for embedded IPv4)', () => {
    expect(throttleBucketOfIp('::1')).toBe('0:0:0:0::/64');
    expect(throttleBucketOfIp('64:ff9b:1::c633:6407')).toBe('64:ff9b:1:0::/64'); // local-use prefix: not the WKP
    expect(throttleBucketOfIp('2001:db8::ffff:c633:6407')).toBe('2001:db8:0:0::/64');
    expect(throttleBucketOfIp('::ffff:1:c633:6407')).toBe('0:0:0:0::/64');
  });
});
