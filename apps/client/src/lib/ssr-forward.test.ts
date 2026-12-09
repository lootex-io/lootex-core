import { describe, expect, it } from 'vitest';
import {
  SSR_AUTH_HEADER,
  VISITOR_IP_HEADER,
  plainIp,
  ssrForwardHeaders,
  visitorIp,
} from './ssr-forward';

const incoming = (headers: Record<string, string>) => new Headers(headers);

describe('SSR forwards the visitor IP (product owner 2026-12-08)', () => {
  it('server side with a secret: both headers, the IP the frontend proxy appended last', () => {
    expect(
      ssrForwardHeaders({
        isServer: true,
        secret: 's3cret',
        incoming: incoming({
          'x-forwarded-for': '6.6.6.6, 10.0.0.9, 203.0.113.7',
        }),
      }),
    ).toEqual({
      [VISITOR_IP_HEADER]: '203.0.113.7',
      [SSR_AUTH_HEADER]: 's3cret',
    });
  });

  it('never in the browser, never without a secret', () => {
    const h = incoming({ 'x-forwarded-for': '203.0.113.7' });
    expect(
      ssrForwardHeaders({ isServer: false, secret: 's3cret', incoming: h }),
    ).toEqual({});
    expect(
      ssrForwardHeaders({ isServer: true, secret: undefined, incoming: h }),
    ).toEqual({});
    expect(
      ssrForwardHeaders({ isServer: true, secret: '', incoming: h }),
    ).toEqual({});
    expect(
      ssrForwardHeaders({ isServer: true, secret: 's', incoming: undefined }),
    ).toEqual({});
  });

  it('a visitor can not choose the forwarded IP by sending X-Forwarded-For itself (leftmost entries are ignored)', () => {
    expect(
      visitorIp(incoming({ 'x-forwarded-for': '1.1.1.1, 198.51.100.4' })),
    ).toBe('198.51.100.4');
  });

  it('falls back to X-Real-IP; anything that is not a plain IP sends nothing', () => {
    expect(visitorIp(incoming({ 'x-real-ip': '2001:db8::1' }))).toBe(
      '2001:db8::1',
    );
    expect(visitorIp(incoming({}))).toBeUndefined();
    expect(
      ssrForwardHeaders({
        isServer: true,
        secret: 's',
        incoming: incoming({
          'x-forwarded-for': '1.2.3.4, evil.example X-Injected: 1',
        }),
      }),
    ).toEqual({});
  });

  it.each([
    '1.2.3.4',
    '255.255.255.255',
    '::1',
    '2001:db8::1',
    '::ffff:1.2.3.4',
  ])('plain IP %s', (ip) => {
    expect(plainIp(ip)).toBe(ip.toLowerCase());
  });

  it.each([
    '256.1.1.1',
    '1.2.3',
    'localhost',
    '',
    '1.2.3.4:80',
    'a b',
    ':',
    'unknown',
  ])('not an IP %j', (v) => {
    expect(plainIp(v)).toBeUndefined();
  });
});
