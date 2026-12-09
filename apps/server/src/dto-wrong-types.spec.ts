/**
 * Fourth review U12: no request DTO turns a value of the wrong type into a
 * 500. `@Transform(({ value }) => value.toLowerCase())` on `offerer`,
 * `exchangeAddress`, `userAddress`, `parseInt(limit)` / `Number(value)` on an
 * object whose String() throws: each was a TypeError, which the exception
 * filter answers with a 500.
 *
 * Every DTO class a handler takes (test-support/route-matrix.ts, the same
 * discovery as the e2e route matrix) gets, field by field (nested body
 * fields included), every shape a query string or a JSON body can carry,
 * through the global pipe (RequestValidationPipe). The answer must be a value
 * or an HttpException 400; anything else thrown fails the test.
 */
import 'reflect-metadata';
import { HttpException } from '@nestjs/common';
import { dtoFields, requestDtos } from '@/test-support/route-matrix';
import { RequestValidationPipe } from '@/common/validators/request-validation.pipe';

/** what Express (any query parser) or JSON.parse can hand a field */
const SHAPES: [string, unknown][] = [
  ['string', 'x'],
  ['empty string', ''],
  ['address-like', '0x\\'],
  ['10 kB string', 'x'.repeat(10_240)],
  ['NUL', 'a\u0000b'],
  ['number', 1],
  ['negative', -1],
  ['float', 1.5],
  ['huge', 1e308],
  ['NaN string', 'NaN'],
  ['true', true],
  ['false', false],
  ['null', null],
  ['array of strings', ['x', 'y']],
  ['empty array', []],
  ['array of numbers', [1, 2]],
  ['array of objects', [{ a: 1 }]],
  ['array with null', [null]],
  ['nested array', [[['x']]]],
  ['object', { a: '1' }],
  ['empty object', {}],
  ['object $or', { $or: [1] }],
  // String() of this throws: `${v}`, parseInt(v), Number(v), v + ''
  ['object toString', { toString: '1' }],
  ['object valueOf', { valueOf: '1', toString: '1' }],
  ['object toLowerCase', { toLowerCase: 'x' }],
  ['object length', { length: 1e9 }],
  ['null-prototype object', Object.assign(Object.create(null), { a: 1 })],
];

const pipe = new RequestValidationPipe();

/** a plain request object with `name` (`a`, `a[].b`, `a.b`) set to `value` */
const plainWith = (name: string, value: unknown): Record<string, unknown> => {
  const root: Record<string, unknown> = {};
  let target = root;
  const parts = name.split('.');
  parts.forEach((part, i) => {
    if (i === parts.length - 1) {
      target[part] = value;
      return;
    }
    const list = part.endsWith('[]');
    const child: Record<string, unknown> = {};
    target[list ? part.slice(0, -2) : part] = list ? [child] : child;
    target = child;
  });
  return root;
};

const TYPE = { query: 'query', path: 'param', body: 'body' } as const;

/** what the pipe throws, other than a 400, for each field x shape of `dto` */
const crashesOf = async (dto: Function, where: keyof typeof TYPE): Promise<string[]> => {
  const crashes: string[] = [];
  for (const field of dtoFields(dto, where)) {
    for (const [label, value] of SHAPES) {
      try {
        await pipe.transform(plainWith(field.name, value), {
          type: TYPE[where],
          metatype: dto as never,
          data: undefined,
        });
      } catch (error) {
        if (error instanceof HttpException && error.getStatus() === 400) continue;
        crashes.push(
          `${dto.name}.${field.name} (${where}) <- ${label}: ${(error as Error)?.constructor?.name}: ${(error as Error)?.message}`,
        );
      }
    }
  }
  return crashes;
};

describe('request DTOs answer a wrong-typed field with a 400, never a TypeError (U12)', () => {
  const dtos = requestDtos(__dirname);

  it('finds the request DTOs (including list items and nested DTOs)', () => {
    expect(dtos.length).toBeGreaterThan(25);
    expect(dtos.map((d) => d.dto.name)).toEqual(
      expect.arrayContaining(['CreateOrderDTO', 'SyncOrderDTO', 'GetAccountOrderReceiveDTO', 'GetAccountQueryDTO']),
    );
  });

  it('every field of every request DTO, every shape', async () => {
    const crashes: string[] = [];
    for (const { dto, in: where } of dtos) crashes.push(...(await crashesOf(dto, where)));
    expect(crashes).toEqual([]);
  });

  it('the check catches the U12 shape (a transform that lower-cases whatever it gets)', async () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { Transform } = require('class-transformer');
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { IsString } = require('class-validator');
    class Hostile {
      offerer: string;
    }
    Transform(({ value }) => value.toLowerCase())(Hostile.prototype, 'offerer');
    IsString()(Hostile.prototype, 'offerer');
    const crashes = await crashesOf(Hostile, 'body');
    expect(crashes).toContain(
      'Hostile.offerer (body) <- number: TypeError: value.toLowerCase is not a function',
    );
  });

  it('PUT orders/disable takes an address as contractAddress (W2 handoff)', async () => {
    const disable = dtos.find((d) => d.dto.name === 'DisableOrdersDTO');
    const run = (value: Record<string, unknown>) =>
      pipe.transform(value, { type: 'query', metatype: disable?.dto as never, data: undefined });
    const error = await run({ contractAddress: 'abc' }).catch((e) => e);
    expect(error).toBeInstanceOf(HttpException);
    expect(await run({ contractAddress: '0x00000000000000000000000000000000000000AA' })).toMatchObject({
      contractAddress: '0x00000000000000000000000000000000000000aa',
    });
  });

  it('an unknown field is a 400 (GET accounts?foo=1 answered the first account)', async () => {
    const accounts = dtos.find((d) => d.dto.name === 'GetAccountQueryDTO');
    const error = await pipe
      .transform({ foo: '1' }, { type: 'query', metatype: accounts?.dto as never, data: undefined })
      .catch((e) => e);
    expect(error).toBeInstanceOf(HttpException);
    expect((error as HttpException).getResponse()).toMatchObject({
      message: ['property foo should not exist'],
    });
  });
});
