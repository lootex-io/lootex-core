import { Link } from '@/components/link';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { safeImageUrl, safeUrl } from './safe-url';

// the components are compiled with the classic JSX runtime in this config
(globalThis as { React?: unknown }).React = React;

describe('safeUrl (S14: a stored URL reaches href/src only when it is https)', () => {
  it.each([
    'javascript:alert(1)',
    '  JaVaScRiPt:alert(1)',
    'java\tscript:alert(1)',
    '\u0000javascript:alert(1)',
    'vbscript:msgbox(1)',
    'data:text/html,<script>alert(1)</script>',
    'data:image/svg+xml,<svg onload=alert(1)>',
    'file:///etc/passwd',
    'ipfs://bafy/1.png',
    'ftp://example.com/x',
    'http://example.com/x',
    '//evil.example/x',
    '/\\evil.example/x',
    '\\\\evil.example',
    'collections/x',
    '../x',
    '#top',
    'https://',
    '',
    '   ',
  ])('refuses %j', (value) => {
    expect(safeUrl(value)).toBeUndefined();
  });

  it.each([undefined, null, 1, {}, ['https://a.example'], true])(
    'refuses the non-string %j',
    (value) => {
      expect(safeUrl(value)).toBeUndefined();
    },
  );

  it.each([
    ['https://example.com/a?b=c#d', 'https://example.com/a?b=c#d'],
    ['  https://example.com/x  ', 'https://example.com/x'],
    ['HTTPS://Example.com/x', 'https://example.com/x'],
    ['/collections/abc', '/collections/abc'],
    ['/logo.svg', '/logo.svg'],
  ])('keeps %j', (value, expected) => {
    expect(safeUrl(value)).toBe(expected);
  });

  it('stored links are https only (product owner 2026-12-08): no http, no mailto, no ipfs:// in an href', () => {
    for (const value of [
      'http://example.com/x',
      'HTTP://example.com/x',
      'mailto:someone@example.com',
      'MAILTO:someone@example.com',
      'ipfs://bafy/1.png',
      'http://localhost:2999/img.png',
      'http://127.0.0.1/img.png',
      'http://[::1]/img.png',
    ]) {
      expect(safeUrl(value), value).toBeUndefined();
    }
  });

  it('http to loopback only under `next dev` (local API images), never in a build', () => {
    vi.stubEnv('NODE_ENV', 'development');
    try {
      expect(safeUrl('http://localhost:2999/img.png')).toBe(
        'http://localhost:2999/img.png',
      );
      expect(safeUrl('http://127.0.0.1/img.png')).toBe('http://127.0.0.1/img.png');
      expect(safeUrl('http://example.com/x')).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
    }
    vi.stubEnv('NODE_ENV', 'production');
    try {
      expect(safeUrl('http://localhost:2999/img.png')).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('safeImageUrl also takes an inline raster or SVG image (wallet icons), nothing else inline', () => {
    const png = 'data:image/png;base64,iVBORw0KGgo=';
    const svg = 'data:image/svg+xml;base64,PHN2Zy8+';
    expect(safeImageUrl(png)).toBe(png);
    expect(safeImageUrl(svg)).toBe(svg);
    expect(safeImageUrl('data:text/html;base64,PHNjcmlwdD4=')).toBeUndefined();
    expect(safeImageUrl('javascript:alert(1)')).toBeUndefined();
    expect(safeImageUrl('https://example.com/a.png')).toBe(
      'https://example.com/a.png',
    );
  });
});

describe('the Link sink (components/link.tsx)', () => {
  const render = (href: string) =>
    renderToStaticMarkup(createElement(Link, { href }, 'x'));

  it('does not render a stored javascript: URL into href', () => {
    const html = render('javascript:alert(document.cookie)');
    expect(html.toLowerCase()).not.toContain('javascript:');
  });

  it('does not render a protocol-relative URL into href', () => {
    expect(render('//evil.example/x')).not.toContain('evil.example');
  });

  it('keeps https and internal links', () => {
    expect(render('https://example.com/x')).toContain(
      'href="https://example.com/x"',
    );
    expect(render('/collections/a')).toContain('href="/collections/a"');
  });
});
