/**
 * Review 6, X12 / class 9: every optional NFT data provider (Alchemy,
 * Moralis, NFTScan) and the gateway in front of them, against a fake HTTP
 * server on 127.0.0.1 through the real HttpService (axios). As found:
 *  - Moralis kept its usage counter in Redis under `moralis_used_count:<API
 *    key>`;
 *  - Moralis `getNftsByContract` pushed each page as ONE item (`result` an
 *    array of arrays, `nftLimit` counting pages);
 *  - Moralis / NFTScan put `JSON.stringify(response.request)` in their error
 *    (circular: a TypeError) and their 429 branch was dead; NFTScan returned
 *    null (callers then crashed on `res['data']`);
 *  - an unsupported chain became `chain=undefined` / `https://undefined.…`
 *    in a URL; the gateway checked `!chainId` instead of the chain lookup
 *    and threw a TypeError.
 * Every provider is optional (AGENTS.md): without its key it is never
 * called (`supports()` false), which the gateway tests below rely on.
 */
import * as http from 'http';
import { AddressInfo } from 'net';
import axios from 'axios';
import { HttpService } from '@nestjs/axios';
import * as fs from 'fs';
import * as path from 'path';
import { MoralisNftApiService } from '../moralis/moralis-nft-api.service';
import { NftscanNftApiService } from '../nftscan/nftscan-nft-api.service';
import { AlchemyNftApiService } from '../alchemy/alchemy-nft-api.service';
import { env } from '@/configuration/env';
import { GatewayService } from './gateway.service';

const KEY = 'SECRET-PROVIDER-KEY-0123456789';
const BACKUP = 'SECRET-BACKUP-KEY-9876543210';
const CONTRACT = '0x00000000000000000000000000000000000000aa';
const UNSUPPORTED_CHAIN = 999_999;

type Handler = (req: http.IncomingMessage, url: URL) => { status: number; body: unknown };

/** a fake provider: answers with `handler`, records every request (path, query, headers) */
const startServer = async (handler: Handler) => {
  const requests: { url: URL; headers: http.IncomingHttpHeaders }[] = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://fake');
    requests.push({ url, headers: req.headers });
    const { status, body } = handler(req, url);
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { base, requests, close: () => new Promise((r) => server.close(r)) };
};

/** everything a service writes to its logs / log service / Redis, as one text */
const capture = () => {
  const lines: string[] = [];
  const push = (...args: unknown[]) => lines.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
  const logger = { debug: push, log: push, warn: push, error: push, verbose: push };
  const logService = { log: push };
  const redisKeys: string[] = [];
  const store = new Map<string, unknown>();
  const cacheService = {
    getCache: async (k: string) => {
      redisKeys.push(k);
      return store.get(k);
    },
    setCache: async (k: string, v: unknown) => {
      redisKeys.push(k);
      store.set(k, v);
      return v;
    },
  };
  return { lines, logger, logService, redisKeys, cacheService };
};

const config = (values: Record<string, string | undefined>) => ({ get: (k: string) => values[k] });

const moralisNft = (i: number) => ({
  token_id: `${i}`,
  token_address: CONTRACT,
  name: 'C',
  symbol: 'C',
  contract_type: 'ERC721',
  owner_of: '0x00000000000000000000000000000000000000bb',
  amount: '1',
  token_uri: '',
  metadata: null,
  possible_spam: false,
});

/** 3 pages of 100 (cursor c1, c2, end) */
const moralisPages: Handler = (_req, url) => {
  const limit = Number(url.searchParams.get('limit'));
  const cursor = url.searchParams.get('cursor') ?? '';
  const page = cursor === '' ? 0 : Number(cursor.slice(1));
  const result = Array.from({ length: limit }, (_, i) => moralisNft(page * 100 + i));
  return { status: 200, body: { result, cursor: page < 2 ? `c${page + 1}` : null } };
};

const makeMoralis = (base: string, cap = capture()) => {
  const service = new MoralisNftApiService(
    config({ MORAILS_URL: base, MORAILS_API_KEY: KEY, MORAILS_API_BACKUP_KEY: BACKUP }) as any,
    new HttpService(axios.create()),
    cap.logService as any,
    cap.cacheService as any,
  );
  (service as any).logger = cap.logger;
  (service as any).pageDelayMs = 0;
  (service as any).retryDelayMs = 0;
  return { service, cap };
};

const soneium = 1868;

describe('X12: Moralis against a fake HTTP server', () => {
  let srv: Awaited<ReturnType<typeof startServer>>;
  let answer: Handler = moralisPages;
  beforeAll(async () => {
    srv = await startServer((req, url) => answer(req, url));
  });
  afterAll(() => srv.close());
  beforeEach(() => {
    answer = moralisPages;
    srv.requests.length = 0;
  });

  it('pages are flat NFTs and nftLimit counts NFTs (the last page asks for what is left)', async () => {
    const { service } = makeMoralis(srv.base);
    const pages: number[] = [];
    const res = await service.getNftsByContract({
      chainId: soneium,
      contractAddress: CONTRACT,
      nftLimit: 150,
      onPage: async (_c, nfts) => {
        pages.push(nfts.length);
      },
    });
    expect(res.result).toHaveLength(150);
    expect(res.result.every((n: any) => !Array.isArray(n) && typeof n.tokenId === 'string')).toBe(true);
    expect(res.total).toBe(150);
    expect(srv.requests.map((r) => r.url.searchParams.get('limit'))).toEqual(['100', '50']);
    expect(pages).toEqual([100, 50]);

    const owned = await service.getNftsByOwner({ chainId: soneium, ownerAddress: CONTRACT, nftLimit: 250 });
    expect(owned.result).toHaveLength(250);
  });

  it('the API key is never in a Redis key name, a log line or an error', async () => {
    const { service, cap } = makeMoralis(srv.base);
    await service.getNftsByContract({ chainId: soneium, contractAddress: CONTRACT, nftLimit: 10 });
    expect(cap.redisKeys.length).toBeGreaterThan(0);
    expect(cap.redisKeys.join('\n')).not.toContain(KEY);
    answer = () => ({ status: 500, body: { message: 'boom' } });
    const err = await service.getContractMetadata({ chainId: soneium, contractAddress: CONTRACT }).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toMatch(/Moralis answered HTTP 500/);
    const seen = [...cap.redisKeys, ...cap.lines, err.message, err.stack].join('\n');
    expect(seen).not.toContain(KEY);
    expect(seen).not.toContain(BACKUP);
    // the key went to the provider, in its header only
    expect(srv.requests[0].headers['x-api-key']).toBe(KEY);
    expect(srv.requests.some((r) => r.url.toString().includes(KEY))).toBe(false);
  });

  it('a 429 is retried with the backup key; still 429 at the end is an error, not undefined', async () => {
    let calls = 0;
    answer = () => (++calls === 1 ? { status: 429, body: {} } : { status: 200, body: { name: 'C', token_address: CONTRACT } });
    const { service } = makeMoralis(srv.base);
    await expect(service.getContractMetadata({ chainId: soneium, contractAddress: CONTRACT })).resolves.toMatchObject({ name: 'C' });
    expect(srv.requests.map((r) => r.headers['x-api-key'])).toEqual([KEY, BACKUP]);

    answer = () => ({ status: 429, body: {} });
    await expect(service.getContractMetadata({ chainId: soneium, contractAddress: CONTRACT })).rejects.toThrow(/Moralis answered HTTP 429/);
  });

  it('an unsupported chain is a clear error, and nothing is requested', async () => {
    const { service } = makeMoralis(srv.base);
    expect(service.supports(UNSUPPORTED_CHAIN)).toBe(false);
    await expect(
      service.getNftsByContract({ chainId: UNSUPPORTED_CHAIN, contractAddress: CONTRACT }),
    ).rejects.toThrow(`Moralis does not serve chain ${UNSUPPORTED_CHAIN}`);
    expect(srv.requests).toHaveLength(0);
  });

  it('without a key it is not offered (optional provider)', () => {
    const cap = capture();
    const service = new MoralisNftApiService(config({}) as any, new HttpService(axios.create()), cap.logService as any, cap.cacheService as any);
    expect(service.supports(soneium)).toBe(false);
  });
});

describe('X12: NFTScan against a fake HTTP server', () => {
  const MANTLE = 5000;
  let srv: Awaited<ReturnType<typeof startServer>>;
  let answer: Handler;
  const pages: Handler = (_req, url) => {
    const limit = Number(url.searchParams.get('limit'));
    const cursor = url.searchParams.get('cursor') ?? '';
    const page = cursor === '' ? 0 : Number(cursor.slice(1));
    const content = Array.from({ length: limit }, (_, i) => ({ token_id: `${page * 100 + i}`, contract_address: CONTRACT, erc_type: 'erc721', amount: '1' }));
    return { status: 200, body: { data: { total: 300, next: page < 2 ? `n${page + 1}` : '', content } } };
  };
  beforeAll(async () => {
    srv = await startServer((req, url) => answer(req, url));
  });
  afterAll(() => srv.close());
  beforeEach(() => {
    answer = pages;
    srv.requests.length = 0;
  });
  const make = () => {
    const cap = capture();
    const service = new NftscanNftApiService(
      new HttpService(axios.create()),
      config({ NFTSCAN_API_KEY: KEY, NFTSCAN_URL: srv.base }) as any,
      cap.logService as any,
    );
    (service as any).logger = cap.logger;
    (service as any).retryDelayMs = 0;
    return { service, cap };
  };

  it('nftLimit counts NFTs; the key is sent in its header only and never logged', async () => {
    const { service, cap } = make();
    const res = await service.getNftsByContract({ chainId: MANTLE, contractAddress: CONTRACT, nftLimit: 150 });
    expect(res.result).toHaveLength(150);
    expect(srv.requests.map((r) => r.url.searchParams.get('limit'))).toEqual(['100', '50']);
    expect(srv.requests[0].headers['x-api-key']).toBe(KEY);
    expect(cap.lines.join('\n')).not.toContain(KEY);
  });

  it('a failure is an error naming the provider and status (no request dump, no key), never null', async () => {
    answer = () => ({ status: 404, body: { msg: 'nope' } });
    const { service } = make();
    const err = await service.getNftsByOwner({ chainId: MANTLE, ownerAddress: CONTRACT }).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toBe('NFTScan answered HTTP 404');
  });

  it('an unsupported chain is a clear error', async () => {
    const { service } = make();
    await expect(service.getNftsByContract({ chainId: UNSUPPORTED_CHAIN, contractAddress: CONTRACT })).rejects.toThrow(
      `NFTScan does not serve chain ${UNSUPPORTED_CHAIN}`,
    );
    expect(srv.requests).toHaveLength(0);
  });
});

describe('X12: Alchemy against a fake HTTP server', () => {
  let srv: Awaited<ReturnType<typeof startServer>>;
  beforeAll(async () => {
    srv = await startServer((_req, url) => {
      const limit = Number(url.searchParams.get('limit'));
      const start = url.searchParams.get('startToken') ?? '';
      const page = start === '' ? 0 : Number(start.slice(1));
      const nfts = Array.from({ length: limit }, (_, i) => ({ tokenId: `${page * 100 + i}`, contract: { address: CONTRACT, tokenType: 'ERC721' } }));
      return { status: 200, body: { nfts, pageKey: page < 2 ? `p${page + 1}` : '' } };
    });
  });
  afterAll(() => srv.close());

  // Alchemy URLs are https://<network>.<ALCHEMY_URL>/nft/v3/<key>/…: the
  // client's requests are sent to the fake server instead
  const make = () => {
    const cap = capture();
    const client = axios.create();
    client.interceptors.request.use((cfg) => {
      const u = new URL(cfg.url!);
      cfg.url = `${srv.base}${u.pathname}${u.search}`;
      return cfg;
    });
    const service = new AlchemyNftApiService(new HttpService(client), config({ ALCHEMY_API_KEY: KEY }) as any, cap.logService as any);
    (service as any).logger = cap.logger;
    (service as any).pageDelayMs = 0;
    (service as any).retryDelayMs = 0;
    return { service, cap };
  };

  it('nftLimit counts NFTs, and the key (in the URL path) is never logged', async () => {
    srv.requests.length = 0;
    const { service, cap } = make();
    const res = await service.getNftsByContract({ chainId: soneium, contractAddress: CONTRACT, nftLimit: 150 });
    expect(res.result).toHaveLength(150);
    expect(srv.requests.map((r) => r.url.searchParams.get('limit'))).toEqual(['100', '50']);
    expect(cap.lines.join('\n')).not.toContain(KEY);
  });

  it('an unsupported chain is a clear error, not a request to https://.g.alchemy.com', async () => {
    srv.requests.length = 0;
    const { service } = make();
    await expect(service.getNftsByContract({ chainId: UNSUPPORTED_CHAIN, contractAddress: CONTRACT })).rejects.toThrow(
      `Alchemy does not serve chain ${UNSUPPORTED_CHAIN}`,
    );
    expect(srv.requests).toHaveLength(0);
  });
});

describe('curated provider selection', () => {
  afterEach(() => jest.restoreAllMocks());

  it('uses RPC for wallet and contract imports even with a configured NFT provider', async () => {
    const provider = { supports: () => true, getNftsByContract: jest.fn(), getNftsByOwner: jest.fn() };
    const gateway = new GatewayService(provider as any, provider as any, provider as any, {} as any);
    const mode = jest.spyOn(env, 'curatedProjects').mockReturnValue(undefined);
    expect(gateway.hasNftApi(soneium)).toBe(true);
    mode.mockReturnValue('[{}]');
    const chain = String(soneium) as any;
    const rpc = jest.spyOn(gateway, 'getNftsByContractOnChain').mockResolvedValue({ result: [] } as any);
    const onPage = jest.fn();
    expect(gateway.hasNftApi(soneium)).toBe(false);
    await expect(gateway.getNftsByOwner(chain, CONTRACT, 1, onPage)).rejects.toThrow('no NFT API');
    await gateway.getNftsByContract(chain, CONTRACT, 1, onPage);
    expect(rpc).toHaveBeenCalledWith(chain, CONTRACT, 1, onPage);
    expect(provider.getNftsByOwner).not.toHaveBeenCalled();
    expect(provider.getNftsByContract).not.toHaveBeenCalled();
  });

  it('ignores optional provider data for curated collection and owner statistics', async () => {
    jest.spyOn(env, 'curatedProjects').mockReturnValue('[{}]');
    const provider = { supports: () => true, getContractMetadata: jest.fn() };
    const gateway = new GatewayService(provider as any, provider as any, provider as any, {} as any);
    const chain = String(soneium) as any;
    jest.spyOn(gateway, 'getOnchainTotalSupply').mockResolvedValue('42' as any);
    expect(await gateway.getContractMetadata(chain, CONTRACT)).toBeUndefined();
    expect(provider.getContractMetadata).not.toHaveBeenCalled();
    expect(await gateway.getAssetTotalOwners(chain, CONTRACT, '1')).toBeNull();
    expect(await gateway.getCollectionStats(chain, CONTRACT)).toBeNull();
    expect(await gateway.getContractTotalSupply(chain, CONTRACT)).toBe(42);
  });
});

describe('X12: GatewayService with an unsupported chain', () => {
  const none = { supports: () => false };
  const rpc = new Proxy({}, { get: () => jest.fn(async () => 'should not be called') });
  const gateway = new GatewayService(none as any, none as any, none as any, rpc as any);

  it.each([
    ['get1155BalanceOf', () => gateway.get1155BalanceOf(`${UNSUPPORTED_CHAIN}` as any, CONTRACT, CONTRACT, '1')],
    ['getNftsByTokenIdsByContractOnChain', () => gateway.getNftsByTokenIdsByContractOnChain(`${UNSUPPORTED_CHAIN}` as any, CONTRACT, ['1'])],
    ['getNftByTokenIdByContractOnChain', () => gateway.getNftByTokenIdByContractOnChain(`${UNSUPPORTED_CHAIN}` as any, CONTRACT, '1')],
    ['getContractOwnerOnChain', () => gateway.getContractOwnerOnChain(`${UNSUPPORTED_CHAIN}` as any, [CONTRACT])],
    ['getContractInfoOnChain', () => gateway.getContractInfoOnChain(`${UNSUPPORTED_CHAIN}` as any, CONTRACT)],
    ['getOwnersByTokenOnChain', () => gateway.getOwnersByTokenOnChain(`${UNSUPPORTED_CHAIN}`, CONTRACT, '1')],
  ])('%s: "chain … is not supported", not a TypeError', async (_name, call) => {
    const err = await (async () => call())().then(
      () => undefined,
      (e) => e,
    );
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(TypeError);
    expect(err.message).toBe(`chain ${UNSUPPORTED_CHAIN} is not supported`);
  });

  it('no provider configured: the provider-only answers are null / undefined, nothing is called', async () => {
    expect(gateway.hasNftApi(soneium)).toBe(false);
    expect(await gateway.getAssetTotalOwners(`${soneium}` as any, CONTRACT, '1')).toBeNull();
    expect(await gateway.getContractMetadata(`${soneium}` as any, CONTRACT)).toBeUndefined();
  });
});

describe('class 9 guard: optional providers make requests only through providerGet', () => {
  const ROOT = path.resolve(__dirname, '..');
  const files = (dir: string): string[] =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) return e.name === 'rpc' ? [] : files(p);
      return /\.ts$/.test(e.name) && !/\.(spec|dbtest)\.ts$/.test(e.name) ? [p] : [];
    });

  it('no httpService.get / firstValueFrom / fetch( outside provider-fetch.ts (rpc/ excluded)', () => {
    const hits = files(ROOT)
      .filter((f) => !f.endsWith(path.join('gateway', 'provider-fetch.ts')))
      .flatMap((f) =>
        fs
          .readFileSync(f, 'utf8')
          .split('\n')
          .map((line, i) => ({ line, i }))
          .filter(({ line }) => /httpService\.(get|post|request)\(|firstValueFrom\(|\bfetch\(|axios\./.test(line))
          .map(({ line, i }) => `${path.relative(ROOT, f)}:${i + 1}: ${line.trim()}`),
      );
    expect(hits).toEqual([]);
  });

  it('every NFT provider (extends BaseNftApi) is covered by this file', () => {
    const providers = files(ROOT)
      .filter((f) => /extends BaseNftApi\b/.test(fs.readFileSync(f, 'utf8')))
      .map((f) => path.basename(f))
      .sort();
    expect(providers).toEqual([
      'alchemy-nft-api.service.ts',
      'moralis-nft-api.service.ts',
      'nftscan-nft-api.service.ts',
    ]);
  });
});
