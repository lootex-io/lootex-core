/**
 * Review 4 (W8, B11 throttler): an IPv6 client usually holds a whole /64
 * (2^64 addresses). Counted per full address, it rotates the interface id
 * and is never limited. Every IPv6 address counts under its /64; an
 * IPv4-mapped IPv6 address under its IPv4 address.
 */
import { throttleTracker, throttleBucketOfIp } from './ssr-visitor';

// @types/jest is not installed in this workspace; declare the globals used here.
declare const describe: any, it: any, expect: any;

const SECRET = 'a3f1c9e07b2d4c5e8f9a0b1c2d3e4f5a6b7c8d9e0f1a2b3c'; // 48 chars, test only

describe('throttler bucket of an address (IPv6 /64)', () => {
  it('two addresses of one IPv6 /64 share a bucket; another /64 does not', () => {
    const a = throttleTracker({ ip: '2001:db8:1:2::1', headers: {} }, undefined);
    const b = throttleTracker({ ip: '2001:db8:1:2:abcd:ef01:2345:6789', headers: {} }, undefined);
    const c = throttleTracker({ ip: '2001:db8:1:3::1', headers: {} }, undefined);
    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });

  it('the forwarded SSR visitor address is bucketed the same way', () => {
    const req = (visitor: string) => ({
      ip: '172.18.0.9',
      headers: { 'x-visitor-ip': visitor, 'x-ssr-auth': SECRET },
    });
    expect(throttleTracker(req('2001:db8::1'), SECRET)).toBe(
      throttleTracker(req('2001:db8::ffff:1'), SECRET),
    );
  });

  it('behind one trusted proxy: spoofed X-Forwarded-For entries are ignored, the IPv6 client counts by /64', () => {
    // Express resolves req.ip with proxy-addr and the `trust proxy` function
    const express = require('express');
    const proxyaddr = require(require.resolve('proxy-addr', { paths: [require.resolve('express')] }));
    const app = express();
    app.set('trust proxy', 1); // docker-compose.prod.yml
    const ipOf = (xff: string) =>
      proxyaddr(
        { socket: { remoteAddress: '172.18.0.2' }, connection: { remoteAddress: '172.18.0.2' }, headers: { 'x-forwarded-for': xff } },
        app.get('trust proxy fn'),
      );
    // the client prepends anything it likes; only the hop the proxy appended counts
    expect(ipOf('6.6.6.6, 7.7.7.7, 198.51.100.9')).toBe('198.51.100.9');
    const a = throttleTracker({ ip: ipOf('1.2.3.4, 2001:db8:aa:bb::1'), headers: {} }, undefined);
    const b = throttleTracker({ ip: ipOf('5.6.7.8, 2001:db8:aa:bb::2'), headers: {} }, undefined);
    expect(a).toBe(b);
  });

  it('IPv4 unchanged; IPv4-mapped IPv6 counts as its IPv4 address; text forms are canonical', () => {
    expect(throttleBucketOfIp('198.51.100.7')).toBe('198.51.100.7');
    expect(throttleBucketOfIp('::ffff:198.51.100.7')).toBe('198.51.100.7');
    expect(throttleBucketOfIp('::FFFF:198.51.100.7')).toBe('198.51.100.7');
    expect(throttleBucketOfIp('2001:DB8:0:0:1::1')).toBe(throttleBucketOfIp('2001:db8::1:0:0:1'));
    expect(throttleBucketOfIp('2001:db8::1')).toBe('2001:db8:0:0::/64');
    expect(throttleBucketOfIp('::1')).toBe('0:0:0:0::/64');
    // not an address (a unix socket peer, nothing): passed through untouched
    expect(throttleBucketOfIp('')).toBe('');
    expect(throttleBucketOfIp('not-an-ip')).toBe('not-an-ip');
  });
});
