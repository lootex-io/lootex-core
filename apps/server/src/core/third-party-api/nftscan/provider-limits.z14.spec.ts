/**
 * Review 8, Z14: NFTScan `getNftsByOwner` ignored `nftLimit`, which bypassed
 * the 500-NFT cap of the public `PUT assets/fetch`. Here EVERY optional NFT
 * provider (Alchemy, Moralis, NFTScan), by owner AND by contract, against a
 * fake HTTP server that has far more NFTs than the limit: the answer and
 * what is handed to `onPage` never exceed `nftLimit`.
 */
import * as http from 'http';
import { AddressInfo } from 'net';
import axios from 'axios';
import { HttpService } from '@nestjs/axios';
import { MoralisNftApiService } from '../moralis/moralis-nft-api.service';
import { NftscanNftApiService } from './nftscan-nft-api.service';
import { AlchemyNftApiService } from '../alchemy/alchemy-nft-api.service';

const KEY = 'SECRET-PROVIDER-KEY-0123456789';
const CONTRACT = '0x00000000000000000000000000000000000000aa';
const OWNER = '0x00000000000000000000000000000000000000bb';
const SONEIUM = 1868;
const MANTLE = 5000;
const AVAILABLE = 1_000; // NFTs the fake provider holds
const LIMIT = 37;

type Answer = (url: URL) => unknown;

const startServer = async (answer: Answer) => {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://fake');
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(answer(url)));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { base, close: () => new Promise((r) => server.close(r)) };
};

const quiet = { debug: () => 0, log: () => 0, warn: () => 0, error: () => 0, verbose: () => 0 };
const logService = { log: () => 0 };
const cacheService = { getCache: async () => undefined, setCache: async (_k: string, v: unknown) => v };
const config = (values: Record<string, string>) => ({ get: (k: string) => values[k] });

/** paged answer: `limit` (capped at 100) items from `cursor` on */
const page = (url: URL, cursorParam: string, make: (i: number) => unknown) => {
  const limit = Math.min(Number(url.searchParams.get('limit') || url.searchParams.get('pageSize') || 100), 100);
  const from = Number((url.searchParams.get(cursorParam) || 'c0').slice(1));
  const items = Array.from({ length: Math.max(0, Math.min(limit, AVAILABLE - from)) }, (_, i) => make(from + i));
  const next = from + items.length < AVAILABLE ? `c${from + items.length}` : '';
  return { items, next };
};

const nftscanAnswer: Answer = (url) => {
  if (url.pathname.includes('/account/own/all/')) {
    // one answer with every NFT of the owner, grouped by collection
    return {
      data: [0, 1].map((c) => ({
        contract_address: CONTRACT,
        contract_name: `C${c}`,
        assets: Array.from({ length: AVAILABLE / 2 }, (_, i) => ({
          token_id: `${c * AVAILABLE + i}`,
          contract_address: CONTRACT,
          erc_type: 'erc721',
          amount: '1',
          owner: OWNER,
        })),
      })),
    };
  }
  const { items, next } = page(url, 'cursor', (i) => ({ token_id: `${i}`, contract_address: CONTRACT, erc_type: 'erc721', amount: '1' }));
  return { data: { total: AVAILABLE, next, content: items } };
};

const moralisAnswer: Answer = (url) => {
  const { items, next } = page(url, 'cursor', (i) => ({
    token_id: `${i}`,
    token_address: CONTRACT,
    contract_type: 'ERC721',
    owner_of: OWNER,
    amount: '1',
    metadata: null,
  }));
  return { result: items, cursor: next || null };
};

const alchemyAnswer: Answer = (url) => {
  const { items, next } = page(url, url.searchParams.has('startToken') ? 'startToken' : 'pageKey', (i) => ({
    tokenId: `${i}`,
    contract: { address: CONTRACT, tokenType: 'ERC721' },
    balance: '1',
  }));
  return { nfts: items, ownedNfts: items, pageKey: next, totalCount: AVAILABLE };
};

type Provider = {
  getNftsByOwner(p: any): Promise<{ result: unknown[] }>;
  getNftsByContract(p: any): Promise<{ result: unknown[] }>;
};

const providers: [string, number, Answer, (base: string) => Provider][] = [
  [
    'NFTScan',
    MANTLE,
    nftscanAnswer,
    (base) => {
      const s = new NftscanNftApiService(new HttpService(axios.create()), config({ NFTSCAN_API_KEY: KEY, NFTSCAN_URL: base }) as any, logService as any);
      Object.assign(s as any, { logger: quiet, retryDelayMs: 0 });
      return s as any;
    },
  ],
  [
    'Moralis',
    SONEIUM,
    moralisAnswer,
    (base) => {
      const s = new MoralisNftApiService(
        config({ MORAILS_URL: base, MORAILS_API_KEY: KEY }) as any,
        new HttpService(axios.create()),
        logService as any,
        cacheService as any,
      );
      Object.assign(s as any, { logger: quiet, retryDelayMs: 0, pageDelayMs: 0 });
      return s as any;
    },
  ],
  [
    'Alchemy',
    SONEIUM,
    alchemyAnswer,
    (base) => {
      const client = axios.create();
      client.interceptors.request.use((cfg) => {
        const u = new URL(cfg.url!);
        cfg.url = `${base}${u.pathname}${u.search}`;
        return cfg;
      });
      const s = new AlchemyNftApiService(new HttpService(client), config({ ALCHEMY_API_KEY: KEY }) as any, logService as any);
      Object.assign(s as any, { logger: quiet, retryDelayMs: 0, pageDelayMs: 0 });
      return s as any;
    },
  ],
];

describe.each(providers)('Z14: %s never returns more than nftLimit NFTs', (_name, chainId, answer, make) => {
  let srv: Awaited<ReturnType<typeof startServer>>;
  beforeAll(async () => {
    srv = await startServer(answer);
  });
  afterAll(() => srv.close());

  it('getNftsByOwner', async () => {
    const handed: number[] = [];
    const res = await make(srv.base).getNftsByOwner({
      chainId,
      ownerAddress: OWNER,
      nftLimit: LIMIT,
      onPage: async (_c: string, nfts: unknown[]) => {
        handed.push(nfts.length);
      },
    });
    expect(res.result.length).toBeGreaterThan(0);
    expect(res.result.length).toBeLessThanOrEqual(LIMIT);
    expect(handed.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(LIMIT);
  });

  it('getNftsByContract', async () => {
    const handed: number[] = [];
    const res = await make(srv.base).getNftsByContract({
      chainId,
      contractAddress: CONTRACT,
      nftLimit: LIMIT,
      onPage: async (_c: string, nfts: unknown[]) => {
        handed.push(nfts.length);
      },
    });
    expect(res.result.length).toBeGreaterThan(0);
    expect(res.result.length).toBeLessThanOrEqual(LIMIT);
    expect(handed.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(LIMIT);
  });
});
