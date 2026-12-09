import {
  BadRequestException,
  HttpException,
  HttpStatus,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { DatabaseError } from 'sequelize';
import { AllExceptionFilter } from './all-exception.filter';
import { looksUpstream, publicMessage, urlsToHost } from './redact';
import { redactText } from '@/core/log/redact';

// @types/jest is not installed in this workspace; declare the globals used here.
declare const describe: any, it: any, expect: any, jest: any, afterEach: any;

const RPC_URL = 'https://user:pw@rpc.example/v2/KEY123?apikey=KEY456';

/** An ethers v5 SERVER_ERROR, the way it reads when the RPC endpoint fails. */
const ethersError = () =>
  Object.assign(
    new Error(
      `missing response (requestBody="{\\"method\\":\\"eth_getTransactionReceipt\\"}", requestMethod="POST", serverError={}, url="${RPC_URL}", code=SERVER_ERROR, version=web/5.7.1)`,
    ),
    { code: 'SERVER_ERROR', url: RPC_URL },
  );

/** A Sequelize database error carrying its SQL (enumerable `sql`, `parent`). */
const sequelizeError = () => {
  const parent = Object.assign(
    new Error('relation "secret_table" does not exist'),
    {
      sql: 'SELECT "id" FROM "secret_table" WHERE "x" = \'1\';',
      code: '42P01',
    },
  );
  return new DatabaseError(parent as any);
};

type Captured = { status?: number; body?: any; headers: Record<string, string> };

/**
 * Runs the filter for one exception on a fake HTTP context. The fake adapter
 * lets the same test run against the old filter (Nest's BaseExceptionFilter
 * replies through the HTTP adapter) and the new one (writes the response).
 */
const run = (exception: unknown, path = '/api/v3/orders') => {
  const captured: Captured = { headers: {} };
  const response = {
    headersSent: false,
    setHeader: (name: string, value: string) => {
      captured.headers[name.toLowerCase()] = value;
    },
    status: (code: number) => {
      captured.status = code;
      return {
        json: (body: unknown) => {
          captured.body = body;
        },
      };
    },
  };
  const adapter = {
    isHeadersSent: () => false,
    reply: (_res: unknown, body: unknown, status: number) => {
      captured.status = status;
      captured.body = body;
    },
    end: () => undefined,
  };
  const filter = new AllExceptionFilter() as any;
  filter.httpAdapterHost = { httpAdapter: adapter };
  filter.applicationRef = adapter;
  const request = { method: 'PUT', path, url: path };
  const host = {
    getType: () => 'http',
    switchToHttp: () => ({
      getRequest: () => request,
      getResponse: () => response,
    }),
    getArgByIndex: (i: number) => [request, response][i],
    getArgs: () => [request, response],
  };
  filter.catch(exception, host);
  return { ...captured, text: JSON.stringify(captured.body ?? '') };
};

/** Everything a response must never contain. */
const LEAKS = [
  /rpc\.example/,
  /KEY123|KEY456/,
  /:\/\//,
  /SELECT|secret_table/,
  /\n\s*at\s/,
  /node_modules|\/app\//,
  /\.ts:\d+/,
];
const expectNoLeak = (text: string) => {
  for (const pattern of LEAKS) expect(text).not.toMatch(pattern);
};

describe('AllExceptionFilter (T2 / B2)', () => {
  afterEach(() => jest.restoreAllMocks());

  it('answers an unexpected (ethers) error with a generic 500, a code and a correlation id', () => {
    const { status, body, headers, text } = run(ethersError());
    expect(status).toBe(500);
    expectNoLeak(text);
    expect(body.message).toBe('Internal Server Error');
    expect(body.code).toBe('INTERNAL_SERVER_ERROR');
    expect(body.correlationId).toMatch(/^[0-9a-f-]{36}$/);
    expect(headers['x-correlation-id']).toBe(body.correlationId);
  });

  it('does not pass ethers text wrapped in our own HttpException(error.message, 400)', () => {
    const { status, body, text } = run(
      new HttpException(ethersError().message, 400),
    );
    expect(status).toBe(400);
    expectNoLeak(text);
    expect(body.message).toBe('Bad Request');
    expect(body.code).toBe('BAD_REQUEST');
  });

  it('does not serialise a Sequelize error passed as the response object', () => {
    const { status, text } = run(
      new HttpException(sequelizeError() as any, HttpStatus.INTERNAL_SERVER_ERROR),
    );
    expect(status).toBe(500);
    expectNoLeak(text);
  });

  it('does not pass a database error message wrapped in a 400', () => {
    const { text } = run(new HttpException(sequelizeError().message, 400));
    expectNoLeak(text);
    const raw = run(sequelizeError());
    expect(raw.status).toBe(500);
    expectNoLeak(raw.text);
  });

  it('does not pass a stack trace with file paths', () => {
    const error = new Error('boom');
    // the leak under test (eslint/error-disclosure.cjs forbids it in code)
    // eslint-disable-next-line no-restricted-syntax
    const { text } = run(new HttpException(error.stack as string, 400));
    expectNoLeak(text);
  });

  it('replaces a URL in our own message and keeps the rest', () => {
    const { body } = run(
      new HttpException(`token uri ${RPC_URL} is not allowed`, 400),
    );
    expect(body.message).toBe('token uri <url> is not allowed');
  });

  it('keeps our own messages and the ValidationPipe field list', () => {
    expect(run(new NotFoundException('Order not found')).body.message).toBe(
      'Order not found',
    );
    const validation = run(
      new BadRequestException(['price must be a number string']),
    );
    expect(validation.status).toBe(400);
    expect(validation.body.message).toEqual(['price must be a number string']);
    expect(validation.body.error).toBe('Bad Request');
    expect(validation.body.correlationId).toBeTruthy();
  });

  it('keeps the order-shape "fee-changed:" refusal verbatim, also at its longest (W5-H5)', () => {
    const recipient = `0x${'ab'.repeat(20)}`;
    const wei = '9'.repeat(78);
    for (const message of [
      `Order shape not accepted: fee-changed: marketplace fee 2.5 % + creator fee 5 % is now due to ${recipient}: ${wei}; the order pays ${wei}, less than its fee ${wei}; sign again`,
      `Order shape not accepted: fee-changed: consideration pays ${recipient}, who is neither the maker nor a fee recipient now; sign again`,
    ]) {
      const { status, body } = run(new HttpException(message, 400));
      expect(status).toBe(400);
      expect(body.message).toBe(message);
      expect(body.message).toContain('fee-changed:');
    }
  });

  it('keeps the 4xx status of a body-parser / Express client error, with a generic message', () => {
    const httpError = (message: string, status: number, type: string) =>
      Object.assign(new Error(message), { status, statusCode: status, expose: true, type });
    for (const [error, status, message] of [
      [httpError('request entity too large', 413, 'entity.too.large'), 413, 'Payload Too Large'],
      [httpError('Unexpected token } in JSON at position 1', 400, 'entity.parse.failed'), 400, 'Bad Request'],
      [httpError('unsupported charset "UTF-7"', 415, 'charset.unsupported'), 415, 'Unsupported Media Type'],
    ] as const) {
      const answer = run(error);
      expect(answer.status).toBe(status);
      expect(answer.body.message).toBe(message);
      expect(answer.body.correlationId).toBe(answer.headers['x-correlation-id']);
    }
    // an upstream error that merely carries an HTTP status (an RPC endpoint's 429) stays a 500
    const rpc = Object.assign(ethersError(), { status: 429 });
    expect(run(rpc).status).toBe(500);
    const unexposed = Object.assign(new Error('x'), { status: 400, type: 'entity.parse.failed' });
    expect(run(unexposed).status).toBe(500);
  });

  it('logs a database error with its name, message, Postgres fields and SQL (W6 wave 3)', () => {
    const lines: string[] = [];
    jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation((message: string) => lines.push(String(message)));
    const parent = Object.assign(new Error('column "foo" does not exist'), {
      code: '42703',
      detail: 'some detail',
      hint: 'Perhaps you meant "fo".',
      position: '8',
      sql: 'SELECT foo FROM asset LIMIT 2',
    });
    const error = new DatabaseError(parent as any);
    // a Sequelize stack starts with a bare "Error"
    error.stack = 'Error\n    at Query.run (/app/node_modules/sequelize/lib/dialects/postgres/query.js:50:25)';
    const { body, text } = run(error);
    const logged = lines.join('\n');
    expect(logged).toContain(body.correlationId);
    expect(logged).toContain('SequelizeDatabaseError: column "foo" does not exist');
    expect(logged).toContain('at Query.run');
    expect(logged).toContain('code=42703');
    expect(logged).toContain('detail=some detail');
    expect(logged).toContain('sql: SELECT foo FROM asset LIMIT 2');
    expectNoLeak(text);
  });

  it('answers an unknown route with a generic 404 (no echo of the path)', () => {
    const { status, body, text } = run(
      new NotFoundException('Cannot GET /api/v3/nope?u=https://evil.example/x'),
    );
    expect(status).toBe(404);
    expect(body.message).toBe('Not Found');
    expectNoLeak(text);
  });

  it('logs the detail; the logger redaction cuts every RPC URL to scheme://host', () => {
    const lines: string[] = [];
    jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation((message: string) => lines.push(String(message)));
    const { body } = run(ethersError());
    const logged = redactText(lines.join('\n')); // the logger's sink redacts the line once (review 5, V2)
    expect(logged).toContain(body.correlationId);
    expect(logged).toContain('missing response');
    expect(logged).toContain('https://rpc.example');
    expect(logged).not.toMatch(/KEY123|KEY456|user:pw/);
  });
});

describe('redaction helpers', () => {
  it('urlsToHost strips userinfo, path, query and fragment', () => {
    expect(urlsToHost(`a ${RPC_URL} b`)).toBe('a https://rpc.example b');
    expect(urlsToHost('wss://node.example:8546/ws/KEY#x')).toBe(
      'wss://node.example:8546',
    );
    expect(urlsToHost('postgres://lootex:secret@db:5432/dex')).toBe(
      'postgres://db:5432',
    );
    expect(urlsToHost('url="https://rpc.example/v2/KEY"')).toBe(
      'url="https://rpc.example"',
    );
  });

  it('looksUpstream flags SQL, stacks, paths and ethers dumps, not our messages', () => {
    expect(looksUpstream('SELECT * FROM "order" WHERE id = 1')).toBe(true);
    expect(looksUpstream('    at Foo.bar (/app/dist/main.js:1:2)')).toBe(true);
    expect(looksUpstream('code=CALL_EXCEPTION')).toBe(true);
    expect(looksUpstream('duplicate key value violates unique constraint')).toBe(true);
    expect(
      looksUpstream("Cannot read properties of undefined (reading 'toLowerCase')"),
    ).toBe(true);
    expect(
      looksUpstream("Cannot destructure property 'accounts' of '(intermediate value)' as it is undefined."),
    ).toBe(true);
    expect(looksUpstream('connect ECONNREFUSED 10.0.0.5:5432')).toBe(true);
    expect(looksUpstream('Order not found')).toBe(false);
    expect(looksUpstream('collection not found')).toBe(false);
    expect(looksUpstream('AuthJwt: no access token supplied')).toBe(false);
    expect(looksUpstream('transaction not found or not mined yet')).toBe(false);
    expect(looksUpstream('price must be a number string')).toBe(false);
    expect(looksUpstream('sortBy must be one of: price, createdAt')).toBe(false);
  });

  it('publicMessage replaces a dump that is too long', () => {
    expect(publicMessage('x'.repeat(601), 400)).toBe('Bad Request');
  });
});
