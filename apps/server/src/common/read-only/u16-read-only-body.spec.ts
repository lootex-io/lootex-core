/**
 * Review 4, U16: the read-only guard's 500 (READ_ONLY_GUARD=throw, the
 * default of development / test / the compose stacks) named the handler and
 * the tables it wrote in the response body. Now: a constant text and the
 * correlation id; the handler and tables go to the log under that id.
 *
 * RED (baseline read-only.interceptor.ts): the body's message is
 * "READ_ONLY_GUARD: U16Controller.write wrote table collections (INSERT)".
 */
import { Controller, Get, INestApplication, Logger } from '@nestjs/common';
import { APP_FILTER, APP_INTERCEPTOR } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import * as request from 'supertest';
import { listenLocal } from '@/test-support/http';
import { ReadOnly } from '@/common/decorators/http-safety.decorator';
import { AllExceptionFilter } from '@/core/exception/all-exception.filter';
import { checkSqlWrite } from './read-only-context';
import { ReadOnlyInterceptor, READ_ONLY_GUARD_PUBLIC_MESSAGE } from './read-only.interceptor';

// @types/jest is not installed in this workspace; declare the globals used here.
declare const describe: any, it: any, expect: any, beforeAll: any, afterAll: any, jest: any;

@Controller('t')
class U16Controller {
  @Get('write')
  @ReadOnly()
  write() {
    // what the Sequelize hook does before an INSERT into collections
    checkSqlWrite(
      { write: true, tables: ['collections'], verb: 'INSERT' },
      'INSERT INTO "collections" ("id") VALUES (1)',
    );
    return { ok: true };
  }
}

describe('U16: the read-only guard answer names no handler or table', () => {
  let app: INestApplication;
  let url: string; // review 11 U2: the app listens on 127.0.0.1
  const logged: string[] = [];

  beforeAll(async () => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation((m: unknown) => {
      logged.push(String(m));
    });
    const moduleRef = await Test.createTestingModule({
      controllers: [U16Controller],
      providers: [
        { provide: APP_INTERCEPTOR, useClass: ReadOnlyInterceptor },
        { provide: APP_FILTER, useClass: AllExceptionFilter },
      ],
    }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
    url = await listenLocal(app);
  });
  afterAll(async () => {
    jest.restoreAllMocks();
    await app?.close();
  });

  it('500 with a constant message and a correlation id; the detail is logged under that id', async () => {
    const res = await request(url).get('/t/write').expect(500);
    expect(res.body.message).toBe(READ_ONLY_GUARD_PUBLIC_MESSAGE);
    expect(res.text).not.toMatch(/U16Controller|collections|INSERT/);
    const id = res.body.correlationId;
    expect(res.headers['x-correlation-id']).toBe(id);
    const line = logged.find((l) => l.includes(`[${id}]`));
    expect(line).toMatch(/U16Controller\.write wrote table collections/);
  });
});
