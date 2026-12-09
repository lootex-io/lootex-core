/**
 * THE gate between a URL that came from data (order book, collection or
 * account fields, token metadata: anything a user or a token contract could
 * have written) and an `href` / `src` (finding S14: a stored `javascript:`
 * link is stored XSS). `architecture.test.ts` (rule e) fails when a JSX
 * `href=` / `src=` takes a value that did not pass through here.
 *
 * Accepted (product owner 2026-12-08: https only; no http, no mailto):
 *   https://…                     any host
 *   http://localhost|127.0.0.1|[::1]  only loopback and only under `next dev`
 *                                 (NODE_ENV=development: local API images)
 *   /path                         a root-relative internal route (not `//`
 *                                 or `/\`, which browsers read as another host)
 * Everything else is refused: other schemes (javascript:, data:, vbscript:,
 * file:, ipfs:, http: to a real host), protocol-relative and relative paths,
 * fragments, non-strings. `ipfs://` is not rendered directly: convert it with
 * the gateway helper (lib/image `getImageUrl`) and pass the RESULT here.
 *
 * Returns the normalised URL (as the browser would read it) or undefined.
 */

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

// characters browsers strip or ignore inside a scheme ("java\tscript:")
// biome-ignore lint/suspicious/noControlCharactersInRegex: that is the point
const IGNORED = /[\u0000-\u001F\u007F\s]/g;

export const safeUrl = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  if (!text) return undefined;

  if (text.startsWith('/')) {
    const second = text.replace(IGNORED, '')[1];
    if (second === '/' || second === '\\') return undefined;
    // biome-ignore lint/suspicious/noControlCharactersInRegex: refuse them
    if (/[\u0000-\u001F\u007F\\]/.test(text)) return undefined;
    return text;
  }

  // an absolute URL must state its scheme itself; nothing is resolved
  // against the page (no base URL)
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return undefined;
  }
  if (url.protocol === 'https:' && url.hostname) return url.href;
  if (
    allowLoopbackHttp() &&
    url.protocol === 'http:' &&
    LOOPBACK.has(url.hostname)
  ) {
    return url.href;
  }
  return undefined;
};

/**
 * Stored links are https only (product owner 2026-12-08: no http, no mailto;
 * ipfs only for images / video, through the gateway). The one exception is a
 * development server (`next dev`), whose local API serves images over
 * http://localhost; a production build never accepts http.
 */
const allowLoopbackHttp = () => process.env.NODE_ENV === 'development';

const INLINE_IMAGE =
  /^data:image\/(?:png|gif|jpeg|webp|avif|svg\+xml)(?:;[a-z0-9=.+-]+)*,[^\s]*$/i;

/**
 * For `<img src>` / next/image only: what `safeUrl` accepts, plus an inline
 * raster or SVG image (EIP-6963 wallet icons are `data:image/svg+xml`; an
 * SVG loaded through <img> runs no script). Never use it for an `href`.
 */
export const safeImageUrl = (value: unknown): string | undefined => {
  if (typeof value === 'string' && INLINE_IMAGE.test(value.trim())) {
    return value.trim();
  }
  return safeUrl(value);
};
