/**
 * The filter in a real Nest HTTP app, registered the way core.module.ts does
 * it (APP_FILTER): routes that throw, an unknown route, a malformed JSON
 * body, the ValidationPipe (third review T2 / B2).
 */
import {
  Body,
  Controller,
  Get,
  HttpException,
  INestApplication,
  Logger,
  Post,
  ValidationPipe,
} from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import * as request from 'supertest';
import { listenLocal } from '@/test-support/http';
import { IsInt } from 'class-validator';
import { DatabaseError } from 'sequelize';
import { AllExceptionFilter } from './all-exception.filter';

// @types/jest is not installed in this workspace; declare the globals used here.
declare const describe: any, it: any, expect: any, beforeAll: any, afterAll: any, jest: any;

const RPC_URL = 'https://rpc.example/v2/KEY123';

class PriceDto {
  @IsInt()
  price: number;
}

@Controller('t')
class ThrowingController {
  @Get('ethers')
  ethers() {
    throw Object.assign(
      new Error(`missing response (url="${RPC_URL}", code=SERVER_ERROR, version=web/5.7.1)`),
      { code: 'SERVER_ERROR' },
    );
  }

  @Get('wrapped')
  wrapped() {
    try {
      this.ethers();
    } catch (error) {
      // the pattern the lint rule now forbids; the filter still holds
      // eslint-disable-next-line no-restricted-syntax
      throw new HttpException(error.message, 400);
    }
  }

  @Get('sql')
  async sql() {
    throw new DatabaseError(
      Object.assign(new Error('relation "secret_table" does not exist'), {
        sql: 'SELECT * FROM "secret_table"',
      }) as any,
    );
  }

  @Get('ours')
  ours() {
    throw new HttpException('collection not found', 404);
  }

  @Post('validated')
  validated(@Body() body: PriceDto) {
    return body;
  }
}

describe('AllExceptionFilter in an HTTP app (T2 / B2)', () => {
  let app: INestApplication;
  let url: string; // review 11 U2: the app listens on 127.0.0.1

  beforeAll(async () => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const moduleRef = await Test.createTestingModule({
      controllers: [ThrowingController],
      providers: [{ provide: APP_FILTER, useClass: AllExceptionFilter }],
    }).compile();
    app = moduleRef.createNestApplication({ logger: false });
    app.useGlobalPipes(new ValidationPipe({ transform: true }));
    await app.init();
    url = await listenLocal(app);
  });

  afterAll(async () => {
    await app?.close();
    jest.restoreAllMocks();
  });

  const expectClean = (response: request.Response) => {
    const text = JSON.stringify(response.body) + JSON.stringify(response.headers);
    expect(text).not.toMatch(/:\/\/|rpc\.example|KEY123|SELECT|secret_table|Cannot (GET|POST)/);
    expect(response.headers['x-correlation-id']).toMatch(/^[0-9a-f-]{36}$/);
    expect(response.body.correlationId).toBe(response.headers['x-correlation-id']);
  };

  it('an unexpected error is a generic 500', async () => {
    const response = await request(url).get('/t/ethers');
    expect(response.status).toBe(500);
    expect(response.body.code).toBe('INTERNAL_SERVER_ERROR');
    expectClean(response);
  });

  it('upstream text wrapped in a 400 is replaced', async () => {
    const response = await request(url).get('/t/wrapped');
    expect(response.status).toBe(400);
    expect(response.body.message).toBe('Bad Request');
    expectClean(response);
  });

  it('a database error is a generic 500', async () => {
    const response = await request(url).get('/t/sql');
    expect(response.status).toBe(500);
    expect(response.body.code).toBe('INTERNAL_SERVER_ERROR');
    expectClean(response);
  });

  it('our own message is kept', async () => {
    const response = await request(url).get('/t/ours');
    expect(response.status).toBe(404);
    expect(response.body.message).toBe('collection not found');
    expectClean(response);
  });

  it('an unknown route is a generic 404', async () => {
    const response = await request(url).get(
      `/nope?u=${encodeURIComponent(RPC_URL)}`,
    );
    expect(response.status).toBe(404);
    expect(response.body.message).toBe('Not Found');
    expectClean(response);
  });

  it('a malformed JSON body is a 400 with no parser detail beyond the message', async () => {
    const response = await request(url)
      .post('/t/validated')
      .set('content-type', 'application/json')
      .send('{bad json');
    expect(response.status).toBe(400);
    expect(response.body.message).toMatch(/JSON/);
    expectClean(response);
  });

  it('a body over the parser limit is a 413 with a generic message (not a 500)', async () => {
    const response = await request(url)
      .post('/t/validated')
      .set('content-type', 'application/json')
      .send(JSON.stringify({ price: 1, pad: 'x'.repeat(200_000) })); // body-parser default limit 100 kB
    expect(response.status).toBe(413);
    expect(response.body.message).toBe('Payload Too Large');
    expectClean(response);
  });

  it('a validation error still names the field', async () => {
    const response = await request(url)
      .post('/t/validated')
      .send({ price: 'x' });
    expect(response.status).toBe(400);
    expect(response.body.message).toEqual(['price must be an integer number']);
    expectClean(response);
  });
});
