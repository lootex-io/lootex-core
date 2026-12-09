/**
 * The API's query-string parser (main.ts: express `query parser`; fourth
 * review U12).
 *
 * Express's default (`qs`, "extended") turns `a[b]=1` into `{ a: { b: '1' } }`
 * and `a[toString]=1` into an object whose String() throws, so any code that
 * read a query value before or beside the DTO (`parseInt(req.query.limit)` in
 * the list interceptors, a named `@Query('slug')`) answered a 500. This
 * parser only ever produces strings and lists (of strings or of lists, at
 * most QUERY_LIST_DEPTH deep), never an object:
 *
 *   a=1                 -> { a: '1' }
 *   a=1&a=2             -> { a: ['1', '2'] }
 *   a[]=1&a[]=2         -> { a: ['1', '2'] }
 *   a[0]=1&a[1]=2       -> { a: ['1', '2'] }        (the client SDK's lists; by index)
 *   a[0][0]=p&a[0][1]=q -> { a: [['p', 'q']] }      (the SDK's sortBy pairs)
 *   a[b]=1              -> { 'a[b]': '1' }          (an unknown key: a 400 under the
 *                                                   global whitelist, ignored by a
 *                                                   named @Query('a'))
 *
 * Keys that name an Object.prototype member (`__proto__`, `toString`,
 * `constructor`, ...) are dropped, as qs does by default; at most
 * QUERY_PARAMETER_LIMIT pairs are read (qs: 1000).
 */
import { REQUEST_BOUNDS } from './request-bounds';

export const QUERY_PARAMETER_LIMIT = 1000;
/** the largest `a[i]` index read as a list position */
export const QUERY_INDEX_MAX = 1000;
/** `a[0][0]` is a list of lists; `a[0][0][0]` stays a literal key */
export const QUERY_LIST_DEPTH = 2;

export type QueryValue = string | QueryValue[];
export type ParsedQuery = Record<string, QueryValue>;

/** `name` followed by 1..QUERY_LIST_DEPTH `[digits]` / `[]` parts */
const LIST_KEY = /^([^[\]]+)((?:\[\d*\])+)$/;

const isPrototypeKey = (key: string) => key in Object.prototype;

/** a list being built: position -> value or nested list */
type Node = Map<number, string | Node>;

const toList = (node: Node): QueryValue[] =>
  [...node.entries()]
    .sort(([a], [b]) => a - b)
    .map(([, v]) => (typeof v === 'string' ? v : toList(v)));

/** the list positions of `a[1][]`, or undefined when the key is not a list key */
const positionsOf = (rawKey: string, order: number): { name: string; at: number[] } | undefined => {
  const m = LIST_KEY.exec(rawKey);
  if (!m) return undefined;
  const parts = m[2].slice(1, -1).split('][');
  if (parts.length > QUERY_LIST_DEPTH) return undefined;
  const at: number[] = [];
  for (const part of parts) {
    if (part === '') {
      // `a[]`: after every indexed position, in arrival order
      at.push(QUERY_INDEX_MAX + 1 + order);
      continue;
    }
    const index = Number(part);
    if (index > QUERY_INDEX_MAX) return undefined;
    at.push(index);
  }
  return { name: m[1], at };
};

export const parseQueryString = (query: string): ParsedQuery => {
  const result: ParsedQuery = {};
  // Express runs its query parser before any middleware: a query string over
  // the length bound is not parsed at all (the bounds middleware, main.ts,
  // answers it, and too many pairs or too long keys / values, with a 400;
  // review 5, V2 / GAP 2)
  if ((query ?? '').length > REQUEST_BOUNDS.queryChars) return result;
  const lists = new Map<string, Node>();
  let count = 0;
  for (const [rawKey, value] of new URLSearchParams(query ?? '')) {
    if (++count > QUERY_PARAMETER_LIMIT) break;
    const list = positionsOf(rawKey, count);
    const key = list?.name ?? rawKey;
    if (isPrototypeKey(key)) continue;
    if (!list) {
      const known = result[key];
      result[key] = known === undefined ? value : [...([] as QueryValue[]).concat(known), value];
      continue;
    }
    let node = lists.get(key) ?? new Map();
    lists.set(key, node);
    list.at.forEach((position, i) => {
      if (i === list.at.length - 1) {
        // a second value for one position is appended after it
        const free = node.has(position) ? QUERY_INDEX_MAX + 1 + count + position : position;
        node.set(free, value);
        return;
      }
      const child = node.get(position);
      if (child instanceof Map) {
        node = child;
      } else {
        const created: Node = new Map();
        // a scalar already at this position stays, as the first element
        if (typeof child === 'string') created.set(-1, child);
        node.set(position, created);
        node = created;
      }
    });
  }
  for (const [key, node] of lists) {
    const known = result[key];
    const values = toList(node);
    result[key] = known === undefined ? values : [...([] as QueryValue[]).concat(known), ...values];
  }
  return result;
};
