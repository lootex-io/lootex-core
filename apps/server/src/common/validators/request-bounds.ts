import type { NextFunction, Request, Response } from 'express';

/**
 * Size bounds of every request (review 5, V2 / GAP 2), enforced before any
 * regex, parser or validator of ours sees the request: main.ts registers
 * {@link requestBoundsMiddleware} first and {@link jsonBodyBoundsMiddleware}
 * right after the body parsers. The numbers and their reasons are in
 * verification/public-endpoints.md ("Request size bounds").
 *
 * Over a bound the answer is a constant body (it never echoes the request)
 * with 413 (body bytes), 431 (headers) or 400 (query string, JSON shape).
 *
 * Every check is a single pass over the raw text or an iterative walk of the
 * parsed body: linear, no regex.
 */
export const REQUEST_BOUNDS = {
  /** bytes of a JSON or form body: the largest legitimate one is a bulk order list (≤ 50 orders of ~2.5 KB) */
  bodyBytes: 256 * 1024,
  /** keys + array elements of a parsed body (a 50-order bulk list has ~3 000) */
  bodyNodes: 10_000,
  /** nesting of a parsed body (a bulk order item is 6 deep) */
  bodyDepth: 16,
  /** one key of a parsed body (DTO fields are short camelCase names) */
  bodyKeyChars: 64,
  /** one string of a parsed body (the longest field is a 2 000-character description) */
  bodyStringChars: 16 * 1024,
  /** the raw query string (a 100-token-id list is ~10 KB) */
  queryChars: 12 * 1024,
  /** one raw query key (`sortBy%5B3%5D%5B1%5D`) */
  queryKeyChars: 128,
  /**
   * one raw query value: as long as the whole query (review 6, X20). The
   * longest legitimate value is a JSON trait filter: 50 CJK traits are
   * ~6.6 KB encoded (4 KB refused them); the client caps a selection at 50
   * traits / 10 KB (client collection-browser/query-params.ts
   * TRAIT_FILTER_LIMITS). Every scan of a value stays linear.
   */
  queryValueChars: 12 * 1024,
  /** query pairs (a 100-token-id list and the other parameters) */
  queryPairs: 256,
  /** one header value */
  headerChars: 8 * 1024,
  /** all header names and values (Node's own limit, --max-http-header-size, is 16 KB including the request line) */
  headersTotalChars: 16 * 1024,
  /** header lines */
  headerCount: 100,
} as const;

type Refusal = { status: number; body: string };

const refusal = (status: number, code: string, message: string): Refusal => ({
  status,
  body: JSON.stringify({ statusCode: status, code, message }),
});

export const REFUSALS = {
  body: refusal(413, 'PAYLOAD_TOO_LARGE', 'Payload Too Large'),
  headers: refusal(431, 'REQUEST_HEADER_FIELDS_TOO_LARGE', 'Request Header Fields Too Large'),
  shape: refusal(400, 'BAD_REQUEST', 'Request exceeds the size bounds'),
} as const;

const refuse = (res: Response, { status, body }: Refusal) => {
  res.status(status);
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('connection', 'close');
  res.end(body);
};

/** the first bound a raw query string exceeds, or undefined */
export const queryOverBounds = (query: string): string | undefined => {
  const b = REQUEST_BOUNDS;
  if (query.length > b.queryChars) return 'query length';
  let pairs = 0;
  let start = 0;
  while (start <= query.length) {
    let end = query.indexOf('&', start);
    if (end < 0) end = query.length;
    if (end > start) {
      if (++pairs > b.queryPairs) return 'query pairs';
      let keyEnd = start;
      while (keyEnd < end && query.charCodeAt(keyEnd) !== 61) keyEnd++; // '='
      if (keyEnd - start > b.queryKeyChars) return 'query key';
      if (end - keyEnd - 1 > b.queryValueChars) return 'query value';
    }
    start = end + 1;
  }
  return undefined;
};

/** the first bound the headers exceed, or undefined (rawHeaders: [name, value, name, value, …]) */
export const headersOverBounds = (rawHeaders: readonly string[]): string | undefined => {
  const b = REQUEST_BOUNDS;
  if (rawHeaders.length / 2 > b.headerCount) return 'header count';
  let total = 0;
  for (let i = 0; i < rawHeaders.length; i += 2) {
    const value = rawHeaders[i + 1] ?? '';
    if (value.length > b.headerChars) return 'header value';
    total += rawHeaders[i].length + value.length;
  }
  return total > b.headersTotalChars ? 'headers total' : undefined;
};

/**
 * The first bound a parsed body exceeds, or undefined. Iterative (a body
 * nested 100 000 deep does not overflow the stack) and stops at the first
 * bound, so it is linear in the body.
 */
export const bodyOverBounds = (body: unknown): string | undefined => {
  const b = REQUEST_BOUNDS;
  if (body === null || typeof body !== 'object') {
    return typeof body === 'string' && body.length > b.bodyStringChars ? 'body string' : undefined;
  }
  let nodes = 0;
  const stack: Array<[unknown, number]> = [[body, 1]];
  while (stack.length) {
    const [value, depth] = stack.pop() as [unknown, number];
    if (typeof value === 'string') {
      if (value.length > b.bodyStringChars) return 'body string';
      continue;
    }
    if (value === null || typeof value !== 'object') continue;
    if (depth > b.bodyDepth) return 'body depth';
    if (Array.isArray(value)) {
      nodes += value.length;
      if (nodes > b.bodyNodes) return 'body nodes';
      for (const item of value) stack.push([item, depth + 1]);
      continue;
    }
    const keys = Object.keys(value);
    nodes += keys.length;
    if (nodes > b.bodyNodes) return 'body nodes';
    for (const key of keys) {
      if (key.length > b.bodyKeyChars) return 'body key';
      stack.push([(value as Record<string, unknown>)[key], depth + 1]);
    }
  }
  return undefined;
};

/**
 * The first middleware of the API (main.ts): headers, the query string and a
 * declared body length, before anything reads them.
 */
export const requestBoundsMiddleware = (req: Request, res: Response, next: NextFunction) => {
  if (headersOverBounds(req.rawHeaders ?? [])) return refuse(res, REFUSALS.headers);
  const url = req.url ?? '';
  const q = url.indexOf('?');
  if (q >= 0 && queryOverBounds(url.slice(q + 1))) return refuse(res, REFUSALS.shape);
  const declared = Number(req.headers['content-length'] ?? 0);
  if (Number.isFinite(declared) && declared > REQUEST_BOUNDS.bodyBytes) {
    return refuse(res, REFUSALS.body);
  }
  return next();
};

/** After the body parsers (main.ts): the parsed body's shape. */
export const jsonBodyBoundsMiddleware = (req: Request, res: Response, next: NextFunction) => {
  if (req.body !== undefined && bodyOverBounds(req.body)) return refuse(res, REFUSALS.shape);
  return next();
};
