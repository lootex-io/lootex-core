/**
 * Review 4 (W8, B11 gateway providers), Alchemy `_fetch`:
 *  - the request URL carries ALCHEMY_API_KEY in its path and was logged as
 *    it is (debug level);
 *  - `if (e.message.indexOf('429'))` is true for every error whose message
 *    does not START with "429" (indexOf -1 is truthy): any failure (500,
 *    DNS, timeout) was retried 5 times at once and then swallowed —
 *    `_fetch` resolved undefined, the caller saw "no NFTs".
 * Now: only an HTTP 429 is retried; any other error, and a 429 after the
 * last attempt, is thrown.
 */
import { of, throwError } from 'rxjs';
import { AlchemyNftApiService } from './alchemy-nft-api.service';

// @types/jest is not installed in this workspace; declare the globals used here.
declare const describe: any, it: any, expect: any, jest: any;

const KEY = 'SECRETALCHEMYKEY123';
const URL = `https://soneium-mainnet.g.alchemy.com/nft/v3/${KEY}/getNFTsForContract?x=1`;

const make = (get: jest.Mock) => {
  const config = { get: (name: string) => (name === 'ALCHEMY_API_KEY' ? KEY : undefined) };
  const service = new AlchemyNftApiService({ get } as any, config as any, { log: jest.fn() } as any);
  const debug = jest.fn();
  (service as any).retryDelayMs = 0;
  (service as any).logger = { debug, log: jest.fn(), warn: jest.fn(), error: jest.fn() };
  return { service, debug };
};

const httpError = (status: number) =>
  Object.assign(new Error(`Request failed with status code ${status}`), {
    response: { status },
  });

describe('AlchemyNftApiService._fetch', () => {
  it('a non-429 failure is thrown at once, not retried and swallowed', async () => {
    const get = jest.fn(() => throwError(() => httpError(500)));
    const { service } = make(get);
    await expect(service._fetch(URL)).rejects.toThrow(/500/);
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('a 429 is retried; still 429 after the last attempt is thrown', async () => {
    const get = jest
      .fn()
      .mockReturnValueOnce(throwError(() => httpError(429)))
      .mockReturnValueOnce(of({ status: 200, data: { ok: 1 } }));
    const { service } = make(get);
    await expect(service._fetch(URL)).resolves.toEqual({ ok: 1 });
    expect(get).toHaveBeenCalledTimes(2);

    const always = jest.fn(() => throwError(() => httpError(429)));
    await expect(make(always).service._fetch(URL)).rejects.toThrow(/429/);
  });

  it('never logs the API key', async () => {
    const get = jest.fn(() => of({ status: 200, data: {} }));
    const { service, debug } = make(get);
    await service._fetch(URL);
    const logged = debug.mock.calls.map((c: unknown[]) => String(c[0])).join('\n');
    expect(logged).not.toContain(KEY);
  });
});
