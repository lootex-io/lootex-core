/**
 * Fourth review U12: the API's query parser hands the code strings and lists
 * of strings only. With Express's default (qs) `limit[toString]=1` was an
 * object whose String() throws, and the list interceptors' `parseInt(req.query.limit)`
 * answered a 500 on a dozen public routes (e2e 27 on the baseline).
 */
import * as express from 'express';
import { QUERY_PARAMETER_LIMIT, parseQueryString } from './query-string';

describe('parseQueryString (U12)', () => {
  it('reads what the client SDK sends: scalars, repeated keys, indexed and bracket lists', () => {
    expect(parseQueryString('a=1&b=x%20y&c=1&c=2&d[0]=p&d[1]=q&e[]=r&e[]=s')).toEqual({
      a: '1',
      b: 'x y',
      c: ['1', '2'],
      d: ['p', 'q'],
      e: ['r', 's'],
    });
    // index order, not arrival order (as qs)
    expect(parseQueryString('d[1]=q&d[0]=p')).toEqual({ d: ['p', 'q'] });
    expect(parseQueryString('')).toEqual({});
  });

  it("reads the SDK's sortBy pairs as a list of lists, as qs did", () => {
    const query = 'sortBy[0][0]=price&sortBy[0][1]=ASC&sortBy[1][0]=endTime&sortBy[1][1]=ASC';
    const qs = express().get('query parser fn');
    expect(parseQueryString(query)).toEqual({ sortBy: [['price', 'ASC'], ['endTime', 'ASC']] });
    expect(parseQueryString(query)).toEqual(qs(query));
  });

  it('agrees with qs on every list form the client and the e2e helpers send', () => {
    const qs = express().get('query parser fn');
    for (const query of [
      'a=1',
      'a=1&a=2',
      'a[]=1&a[]=2',
      'a[0]=x&a[1]=y&b=z',
      'hashes[0]=0x1&hashes[1]=0x2&limit=2&page=1',
      'ownerAddresses[0]=0xab&collectionSlug=soneium%3A0xab',
    ]) {
      expect(parseQueryString(query)).toEqual(qs(query));
    }
  });

  it('never produces an object: other bracket keys stay literal keys', () => {
    const parsed = parseQueryString(
      'limit[toString]=1&page[a][b]=1&x[0][a]=1&y[$or]=1&z[99999]=1&w[0][0][0]=1',
    );
    expect(parsed).toEqual({
      'limit[toString]': '1',
      'page[a][b]': '1',
      'x[0][a]': '1',
      'y[$or]': '1',
      'z[99999]': '1',
      'w[0][0][0]': '1',
    });
    const noObject = (v: unknown): boolean =>
      typeof v === 'string' || (Array.isArray(v) && v.every(noObject));
    expect(Object.values(parsed).every(noObject)).toBe(true);
    expect(parseQueryString('a=1&a[0][0]=x&a[0][1]=y')).toEqual({ a: ['1', ['x', 'y']] });
  });

  it('drops keys that name an Object.prototype member', () => {
    const parsed = parseQueryString('__proto__=1&toString=x&constructor=y&hasOwnProperty=z&ok=1');
    expect(parsed).toEqual({ ok: '1' });
    expect(Object.getPrototypeOf(parsed)).toBe(Object.prototype);
    expect(typeof parsed.toString).toBe('function');
  });

  it('reads at most QUERY_PARAMETER_LIMIT pairs', () => {
    const many = Array.from({ length: QUERY_PARAMETER_LIMIT + 50 }, (_, i) => `k=${i}`).join('&');
    expect((parseQueryString(many).k as string[]).length).toBe(QUERY_PARAMETER_LIMIT);
  });

  it("Express's default parser is what made the 500 (why main.ts replaces it)", () => {
    const qs = express().get('query parser fn');
    const limit = qs('limit[toString]=1').limit;
    expect(typeof limit).toBe('object');
    expect(() => parseInt(limit, 10)).toThrow(TypeError);
    expect(() => parseInt(parseQueryString('limit[toString]=1').limit as string, 10)).not.toThrow();
  });
});
