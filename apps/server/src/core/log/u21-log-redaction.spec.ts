/**
 * Review 4, U21: no log line of any process carries an RPC key or a URL
 * beyond its host, whatever a call site logs. Real error objects of the
 * installed ethers v5 and viem, produced against a local JSON-RPC server
 * whose URL carries a key and whose error text echoes a keyed URL (the
 * e2e 23 fault), go through
 *   1. the redactor (core/log/redact.ts), and
 *   2. the logger path every process uses: LoggerModule with
 *      loggerParams() (core/log/pino-options.ts), AppLogger as Nest's
 *      logger, Nest `new Logger(…)` instances, PinoLogger directly.
 *
 * RED (baseline: AppLogger passed text through, nestjs-pino had no hook and
 * no redacting sink): the "logger path" cases find the key in the captured
 * lines.
 */
import { Controller, Get, INestApplication, Logger, Module } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { LoggerModule, PinoLogger } from 'nestjs-pino';
import { __resetOutOfContextForTests } from 'nestjs-pino/PinoLogger';
import { createServer, Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { ethers } from 'ethers';
import { createPublicClient, http as viemHttp } from 'viem';
import * as request from 'supertest';
import { listenLocal } from '@/test-support/http';
import { AppLogger } from './app-log';
import { loggerParams } from './pino-options';
import {
  REDACTED,
  redactForLog,
  redactText,
  setSecretSourceForTests,
} from './redact';
import { secretValuesOf } from '@/configuration/log-secrets';

// @types/jest is not installed in this workspace; declare the globals used here.
declare const describe: any, it: any, expect: any, beforeAll: any, afterAll: any;

const KEY = 'SECRETKEY0123abc';
const NODE_KEY = 'E2EKEY0123';
const NODE_URL = `https://rpc.example/v2/${NODE_KEY}`;

let server: Server;
let rpcUrl: string;

/** a node that answers every call with an error echoing a keyed URL */
const startNode = () =>
  new Promise<void>((resolve) => {
    server = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const calls = JSON.parse(body || '{}');
        const answer = (call: { id?: number }) => ({
          jsonrpc: '2.0',
          id: call?.id ?? 1,
          error: { code: -32000, message: `node down at ${NODE_URL} (apikey=${NODE_KEY})` },
        });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(Array.isArray(calls) ? calls.map(answer) : answer(calls)));
      });
    });
    server.listen(0, '127.0.0.1', () => {
      rpcUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v2/${KEY}`;
      resolve();
    });
  });

const ethersError = async (): Promise<Error> => {
  const provider = new ethers.providers.StaticJsonRpcProvider(rpcUrl, 1868);
  try {
    await provider.call({ to: `0x${'11'.repeat(20)}`, data: '0x46423aa7' });
  } catch (e) {
    return e as Error;
  }
  throw new Error('the node answered');
};

const ethersBlockError = async (): Promise<Error> => {
  const provider = new ethers.providers.StaticJsonRpcProvider(rpcUrl, 1868);
  try {
    await provider.getBlock('latest');
  } catch (e) {
    return e as Error;
  }
  throw new Error('the node answered');
};

const viemError = async (): Promise<Error> => {
  const client = createPublicClient({ transport: viemHttp(rpcUrl, { retryCount: 0 }) });
  try {
    await client.getBlockNumber();
  } catch (e) {
    return e as Error;
  }
  throw new Error('the node answered');
};

/** the leaks of a text: the keys and any URL with a path */
const leaks = (text: string): string[] => {
  const found: string[] = [];
  for (const secret of [KEY, NODE_KEY]) if (text.includes(secret)) found.push(secret);
  const withPath = text.match(/[a-z][a-z0-9+.-]*:\/\/[^\s"'\\]+\/[^\s"'\\]+/gi) ?? [];
  found.push(...withPath);
  return found;
};

describe('U21 log redaction', () => {
  beforeAll(async () => {
    await startNode();
    // the process's loaded secrets: the configured RPC URL (with its key)
    setSecretSourceForTests(() => secretValuesOf({ CHAIN_RPC_URL_MAIN: rpcUrl, POSTGRES_PASSWORD: 'pg-pass-12345' }));
  });
  afterAll(() => {
    setSecretSourceForTests();
    server?.close();
  });

  it('the raw errors do carry the keys (else this test proves nothing)', async () => {
    const e = await ethersError();
    expect(`${e.message}`).toContain(KEY);
    expect(`${e.message}`).toContain(NODE_KEY);
    const v = await viemError();
    expect(`${v.message}`).toContain(KEY);
  });

  it('redactText: URLs to host, key parameters, configured secrets', () => {
    expect(redactText(`at ${NODE_URL}/x?y=1`)).toBe('at https://rpc.example');
    expect(redactText('postgres://u:pw@db:5432/dex')).toBe('postgres://db:5432');
    expect(redactText(`(apikey=${NODE_KEY})`)).toBe(`(apikey=${REDACTED})`);
    expect(redactText('GET /x?key=abc123&token=t0k3n&page=1')).toBe(`GET /x?key=${REDACTED}&token=${REDACTED}&page=1`);
    expect(redactText('"api_key":"zzz111"')).toBe(`"api_key":"${REDACTED}"`);
    expect(redactText(`bare key ${KEY} in text`)).toBe(`bare key ${REDACTED} in text`);
    expect(redactText('password pg-pass-12345 leaked')).toBe(`password ${REDACTED} leaked`);
    // JSON-escaped text keeps its escapes
    const json = JSON.stringify({ msg: `"node down at ${NODE_URL}"` });
    expect(() => JSON.parse(redactText(json))).not.toThrow();
    expect(leaks(redactText(json))).toEqual([]);
    // ours stays readable
    expect(redactText('Order not found; cacheKey=collection:best:x; token 39')).toBe(
      'Order not found; cacheKey=collection:best:x; token 39',
    );
    expect(redactText(redactText(`x ${NODE_URL}`))).toBe(redactText(`x ${NODE_URL}`));
  });

  it('redactForLog: ethers v5 errors (call exception, server error) and nested fields', async () => {
    for (const error of [await ethersError(), await ethersBlockError()]) {
      const out = JSON.stringify(redactForLog(error));
      expect(leaks(out)).toEqual([]);
      // the detail an operator needs is kept
      expect(out).toMatch(/node down at https:\/\/rpc\.example/);
      expect(out).toMatch(/http:\/\/127\.0\.0\.1:\d+/);
      expect(out).not.toContain(REDACTED + '/');
      // also as a message pasted into a template literal (the U21 call site)
      expect(leaks(redactText(`revalidate x: ${error.message}`))).toEqual([]);
    }
  });

  it('redactForLog: viem errors (url, details, metaMessages, cause chain)', async () => {
    const error = await viemError();
    expect(JSON.stringify((error as any).cause ?? {}) + (error as any).details + (error as any).metaMessages).toBeDefined();
    const out = JSON.stringify(redactForLog(error));
    expect(leaks(out)).toEqual([]);
    expect(leaks(redactText(String(error)))).toEqual([]);
  });

  it('redactForLog: plain objects, headers, cycles', () => {
    const o: any = { headers: { authorization: 'Bearer abc', cookie: 'jwt=x' }, url: rpcUrl, nested: [{ u: NODE_URL }] };
    o.self = o;
    const out = JSON.stringify(redactForLog(o));
    expect(leaks(out)).toEqual([]);
    expect(out).not.toContain('Bearer abc');
    expect(out).toContain('[Circular]');
  });

  describe('the logger path (LoggerModule + loggerParams + AppLogger)', () => {
    for (const production of [true, false]) {
      it(`every way of logging is redacted (${production ? 'production' : 'development'} settings)`, async () => {
        const lines: string[] = [];
        // PinoLogger keeps its first out-of-request logger for the process
        __resetOutOfContextForTests();
        @Controller('t')
        class T {
          constructor(private readonly pino: PinoLogger) {}
          @Get()
          async get() {
            const e = await ethersError();
            new Logger('X').warn(`getBestCollectionOffer: revalidate 1: ${e.message}`);
            this.pino.info({ query: `?apikey=${NODE_KEY}` }, 'request');
            return 'ok';
          }
        }
        @Module({
          imports: [LoggerModule.forRoot(loggerParams({ production, sink: { write: (l: string) => lines.push(l) } }))],
          controllers: [T],
          providers: [AppLogger],
        })
        class M {}
        const moduleRef = await Test.createTestingModule({ imports: [M] }).compile();
        const app: INestApplication = moduleRef.createNestApplication({ bufferLogs: true });
        app.useLogger(app.get(AppLogger));
        await app.init();
        // review 11 U2: the app listens on 127.0.0.1
        const url = await listenLocal(app);
        try {
          const e = await ethersError();
          const v = await viemError();
          const logger = new Logger('Poller');
          logger.warn(`chain 1868 RPC Error: ${e.message}`);
          logger.error(e);
          logger.error(`failed: ${v.message}`, (v as Error).stack);
          logger.log({ url: rpcUrl, error: e });
          logger.debug(`switchRpcIndex : ${rpcUrl}`);
          logger.verbose(v);
          const pino = await app.resolve(PinoLogger);
          pino.error(e, 'raw error first');
          pino.warn({ err: v, rpc: rpcUrl }, 'merging object');
          pino.info('interpolated %s and %o', e.message, { url: rpcUrl });
          await request(url).get(`/t?apikey=${NODE_KEY}&token=${KEY}`).expect(200, 'ok');
        } finally {
          await app.close();
        }
        const all = lines.join('');
        expect(all).toMatch(/RPC Error/);
        expect(all).toMatch(/getBestCollectionOffer: revalidate/);
        expect(all).toMatch(/raw error first/);
        expect(leaks(all)).toEqual([]);
        if (production) {
          // the JSON lines stay JSON
          for (const line of lines.join('').split('\n').filter(Boolean)) {
            expect(() => JSON.parse(line)).not.toThrow();
          }
        }
      });
    }
  });
});
