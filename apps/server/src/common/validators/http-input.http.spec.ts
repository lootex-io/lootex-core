/**
 * Fourth review U12 in a real Nest HTTP app, set up as main.ts does it: the
 * Express instance of createHttpServer() (query parser) and the global
 * RequestValidationPipe. A route that reads `req.query.limit` beside its DTO
 * (as the list interceptors do) and the real GET accounts DTO.
 */
import {
  Controller,
  Get,
  INestApplication,
  Logger,
  Query,
  UseInterceptors,
} from '@nestjs/common';
import { OrderList } from '@/api/v3/order/order.interceptor';
import { APP_FILTER } from '@nestjs/core';
import { ExpressAdapter } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import * as request from 'supertest';
import { listenLocal } from '@/test-support/http';
import { AllExceptionFilter } from '@/core/exception/all-exception.filter';
import { GetAccountQueryDTO } from '@/api/v3/account/account.dto';
import { GetOrderDTO } from '@/api/v3/order/order.dto';
import { createHttpServer } from './http-input';
import { RequestValidationPipe } from './request-validation.pipe';

// @types/jest is not installed in this workspace; declare the globals used here.
declare const describe: any, it: any, expect: any, beforeAll: any, afterAll: any, jest: any;

@Controller('t')
class ProbeController {
  @Get('accounts')
  accounts(@Query() query: GetAccountQueryDTO) {
    return { query };
  }

  // the real list interceptor: it reads req.query.page / limit before the pipe runs
  @Get('orders')
  @UseInterceptors(OrderList)
  orders(@Query() query: GetOrderDTO) {
    return { orders: [query.sortBy ?? null, query.tokenIds ?? null], count: 0 };
  }
}

const boot = async (server?: ReturnType<typeof createHttpServer>) => {
  const moduleRef = await Test.createTestingModule({
    controllers: [ProbeController],
    providers: [{ provide: APP_FILTER, useClass: AllExceptionFilter }],
  }).compile();
  const app = server
    ? moduleRef.createNestApplication(new ExpressAdapter(server), { logger: false })
    : moduleRef.createNestApplication({ logger: false });
  app.useGlobalPipes(new RequestValidationPipe());
  await app.init();
  return app;
};

describe('HTTP input as main.ts sets it up (U12)', () => {
  let app: INestApplication;
  let stock: INestApplication;
  // review 11 U2: both listen on 127.0.0.1, each on its own port
  let appUrl: string;
  let stockUrl: string;

  beforeAll(async () => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    app = await boot(createHttpServer());
    stock = await boot();
    appUrl = await listenLocal(app);
    stockUrl = await listenLocal(stock);
  });

  afterAll(async () => {
    await app?.close();
    await stock?.close();
    jest.restoreAllMocks();
  });

  it('GET accounts?foo=1 is a 400 (it answered the first account)', async () => {
    const response = await request(appUrl).get('/t/accounts?foo=1');
    expect(response.status).toBe(400);
    expect(response.body.message).toEqual(['property foo should not exist']);
    const ok = await request(appUrl).get('/t/accounts?username=alice');
    expect(ok.status).toBe(200);
    expect(ok.body.query).toEqual({ username: 'alice' });
  });

  it('an object-shaped query value is never handed to the code (it was a 500)', async () => {
    const before = await request(stockUrl).get('/t/orders?limit[toString]=1');
    expect(before.status).toBe(500); // Express's default parser: what the baseline did
    expect(before.body).toMatchObject({ code: 'INTERNAL_SERVER_ERROR' });
    const after = await request(appUrl).get('/t/orders?limit[toString]=1');
    expect(after.status).toBe(400); // `limit[toString]` is an unknown field
    expect(after.body.message).toEqual(['property limit[toString] should not exist']);
  });

  it("the client SDK's lists and sortBy pairs still arrive", async () => {
    const response = await request(appUrl).get(
      '/t/orders?sortBy[0][0]=price&sortBy[0][1]=ASC&sortBy[1][0]=endTime&sortBy[1][1]=ASC&limit=5&page=1&tokenIds[0]=1&tokenIds[1]=2',
    );
    expect(response.body).toMatchObject({ pagination: { limitPerPage: 5 } });
    expect(response.status).toBe(200);
    const [sortBy, tokenIds] = response.body.orders;
    expect(sortBy).toHaveLength(2);
    expect(tokenIds).toEqual(['1', '2']);
  });
});
