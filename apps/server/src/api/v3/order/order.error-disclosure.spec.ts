/**
 * Review 3, T2: RPC URLs (CHAIN_RPC_URL_* may carry a provider key) must not
 * reach a public answer of the order routes.
 *   - `GET orders/event-poller/status` answered the raw error object of a
 *     failed chain read ({chainName, error});
 *   - `POST orders`, `POST orders/bulk`, `GET orders/sync` and
 *     `PUT orders/sync/:chainId/:txHash` turned any caught error into
 *     `new HttpException(error.message, 400)`.
 */
import { readFileSync, readdirSync } from 'fs';
import { join } from 'path';
import { HttpException } from '@nestjs/common';
import { ActiveChainConfig } from '@/common/utils/chain.config';
import { OrderController } from './order.controller';
import { OrderService } from './order.service';

const KEYED = 'https://rpc.example.invalid/v2/SECRET-API-KEY-123';
const SECRET = /SECRET-API-KEY|rpc\.example\.invalid/;

/** what ethers v5 throws for a failed JSON-RPC request: enumerable url / body */
const ethersError = () =>
  Object.assign(
    new Error(
      `missing response (requestBody="{}", requestMethod="POST", serverError={}, url="${KEYED}", code=SERVER_ERROR, version=web/5.7.1)`,
    ),
    { reason: 'missing response', code: 'SERVER_ERROR', url: KEYED, requestBody: '{}' },
  );

/** the body Nest would answer for what the handler threw */
const answerOf = async (p: Promise<unknown>) => {
  try {
    return JSON.stringify(await p);
  } catch (error) {
    return error instanceof HttpException
      ? JSON.stringify(error.getResponse())
      : 'not an HttpException (the global filter answers a generic 500)';
  }
};

describe('T2: order routes do not answer upstream error text', () => {
  it('GET orders/event-poller/status answers no part of a failed chain read', async () => {
    const service: any = Object.assign(Object.create(OrderService.prototype), {
      logger: { debug: jest.fn(), log: jest.fn(), warn: jest.fn(), error: jest.fn() },
      gatewayService: { getBlock: jest.fn(async () => { throw ethersError(); }) },
      pollerProgressRepository: { findOne: jest.fn(async () => ({ lastPolledBlock: 1 })) },
      configService: { get: jest.fn() },
    });
    const answer = JSON.stringify(await service.getEventPollerStatus());
    expect(answer).not.toMatch(SECRET);
    expect(answer).not.toContain('requestBody');
  });

  const controllerWith = (service: Record<string, unknown>) =>
    new OrderController(service as any, null as any);

  const order = { chainId: `${ActiveChainConfig.id}`, exchangeAddress: '0x1' } as any;

  it.each([
    [
      'POST orders',
      (c: OrderController) => c.createSeaportOrder(order, { headers: {} }),
    ],
    [
      'POST orders/bulk',
      (c: OrderController) => c.createBulkSeaportOrder([order], { headers: {} }),
    ],
    [
      'GET orders/sync',
      (c: OrderController) =>
        c.syncSeaportOrder({ hash: `0x${'ab'.repeat(32)}`, chainId: order.chainId } as any),
    ],
    [
      'PUT orders/sync/:chainId/:txHash',
      (c: OrderController) =>
        c.syncSeaportOrderByTxHash('1.2.3.4', order.chainId, `0x${'ab'.repeat(32)}`, {} as any),
    ],
  ])('%s: an RPC failure is answered without its URL', async (_route, call) => {
    const fail = jest.fn(async () => {
      throw ethersError();
    });
    const controller = controllerWith({
      assertOrderTarget: jest.fn(),
      assertOrderShape: fail,
      syncOrderByHash: fail,
      syncSeaportOrderByTxHash: fail,
    });
    const answer = await answerOf(call(controller));
    expect(fail).toHaveBeenCalled();
    expect(answer).not.toMatch(SECRET);
  });

  it('a refusal of the route itself (HttpException) keeps its message', async () => {
    const controller = controllerWith({
      assertOrderTarget: jest.fn(() => {
        throw new HttpException('Unsupported exchangeAddress 0x1', 400);
      }),
    });
    expect(await answerOf(controller.createSeaportOrder(order, { headers: {} }))).toContain(
      'Unsupported exchangeAddress',
    );
  });

  it('no file of the order API builds an HttpException from a caught error text', () => {
    const dir = __dirname;
    const offenders: string[] = [];
    for (const file of readdirSync(dir).filter(
      (f) => f.endsWith('.ts') && !f.endsWith('.spec.ts') && !f.endsWith('.dbtest.ts'),
    )) {
      const text = readFileSync(join(dir, file), 'utf8');
      const patterns = [
        // new HttpException(error.message, …) / (`… ${e?.message}`, …), also over lines
        /HttpException\(\s*(e|err|error)\??\.message/g,
        /HttpException\(\s*`[^`]*\$\{\s*(e|err|error)\??\.message/g,
        // a caught error object put into an answer: { error: e }
        /\berror:\s*(e|err|error)\s*[,}\n]/g,
      ];
      for (const pattern of patterns) {
        for (const match of text.matchAll(pattern)) {
          const line = text.slice(0, match.index).split('\n').length;
          offenders.push(`${file}:${line}: ${match[0].replace(/\s+/g, ' ')}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});
