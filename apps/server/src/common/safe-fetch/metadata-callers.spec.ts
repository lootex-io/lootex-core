import * as http from 'http';
import { AddressInfo } from 'net';
import axios from 'axios';
import { HttpService } from '@nestjs/axios';
import { RpcService } from '@/core/third-party-api/rpc/rpc.service';
import { LibsService } from '@/common/libs/libs.service';

declare const describe: any, it: any, expect: any, jest: any, beforeAll: any, afterAll: any;

// R9: the services that fetch a contract-supplied URL (tokenURI,
// animation_url) must not reach a private address. A local server on
// 127.0.0.1 stands in for 169.254.169.254 / postgres:5432.
describe('metadata callers never fetch a private address (R9)', () => {
  let server: http.Server;
  let base: string;
  const hits: string[] = [];

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      hits.push(req.url ?? '');
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ name: 'secret', image: 'https://x/y.png' }));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise((r) => server.close(r)));

  const quietLogger = { error: jest.fn(), warn: jest.fn(), debug: jest.fn(), log: jest.fn() };
  const rpc = (): any =>
    Object.assign(Object.create(RpcService.prototype), {
      logger: quietLogger,
      logService: { log: jest.fn() },
      httpService: new HttpService(axios),
    });
  const libs = (): any =>
    Object.assign(Object.create(LibsService.prototype), {
      logger: quietLogger,
      httpService: new HttpService(axios),
    });

  it('RpcService.getMetadata refuses a tokenURI on 127.0.0.1', async () => {
    hits.length = 0;
    const metadata = await rpc().getMetadata(`${base}/meta.json`);
    expect(metadata).toBeNull();
    expect(hits).toEqual([]);
  });

  it('RpcService.fetchMetadata (batch) refuses a tokenURI on 127.0.0.1', async () => {
    hits.length = 0;
    const finalResult = { result: [{ tokenUri: `${base}/batch.json`, metadata: null }] };
    await rpc().fetchMetadata(finalResult);
    expect(finalResult.result[0].metadata).toBe('');
    expect(hits).toEqual([]);
  });

  it('LibsService.parseAnimationType does not HEAD an animation_url on 127.0.0.1', async () => {
    hits.length = 0;
    await libs().parseAnimationType(`${base}/anim`);
    expect(hits).toEqual([]);
  });

  it('getMetadata still decodes a data: tokenURI (the e2e fixtures use one)', async () => {
    const m = await rpc().getMetadata(
      'data:application/json;utf8,{"name":"E2E 721 item","description":"e2e fixture"}',
    );
    expect(m).toEqual({ name: 'E2E 721 item', description: 'e2e fixture' });
  });

  it('an explicitly allowed host is still fetched and parsed (the allowed path works)', async () => {
    hits.length = 0;
    const svc = rpc();
    svc.metadataFetchOptions = { allowHosts: ['127.0.0.1'] };
    const m = await svc.getMetadata(`${base}/allowed.json`);
    expect(m).toEqual({ name: 'secret', image: 'https://x/y.png' });
    expect(hits.length).toBeGreaterThan(0);
  });
});
