/**
 * Review 6, X23 (class: "invalid input is an error, never a silent
 * default"). A request DTO transform must not turn a value it does not
 * understand into `undefined` / `null` / a default: `GET orders?offerType=
 * Collection` went through `OfferType[value]` (keys are upper case), became
 * `undefined`, `@IsOptional()` let it through, and the collection-offers tab
 * listed every offer of the collection; `?category=nonsense` listed every
 * order; `creatorFeeAddress: 123` cleared the stored recipient.
 *
 * Every field of every request DTO (test-support/route-matrix.ts, the same
 * discovery as dto-wrong-types.spec.ts) gets a value no field of this API can
 * mean. The global pipe must either answer 400, or hand the handler a value
 * that still carries what was sent (free text, a lower-cased string, a list
 * of it). Anything else (the field missing, null, a number, a default) is a
 * silent drop and fails the test.
 */
import 'reflect-metadata';
import { HttpException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { dtoFields, requestDtos } from '@/test-support/route-matrix';
import { REQUEST_VALIDATION_OPTIONS } from '@/common/validators/request-validation.pipe';

const JUNK = 'Zq9junkQ';

// what ValidationPipe passes to class-transformer / class-validator
const PIPE_TRANSFORM = {};
const PIPE_VALIDATE = {
  whitelist: REQUEST_VALIDATION_OPTIONS.whitelist,
  forbidNonWhitelisted: false,
};

const TYPE = { query: 'query', path: 'param', body: 'body' } as const;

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

const valueAt = (root: unknown, name: string): unknown =>
  name.split('.').reduce<unknown>((node, part) => {
    if (node === undefined || node === null) return undefined;
    const list = part.endsWith('[]');
    const child = (node as Record<string, unknown>)[list ? part.slice(0, -2) : part];
    return list && Array.isArray(child) ? child[0] : child;
  }, root);

/** what was sent is still in what the handler gets */
const carries = (value: unknown, sent: string): boolean =>
  value !== undefined &&
  value !== null &&
  JSON.stringify(value).toLowerCase().includes(sent.toLowerCase());

/** the fields of `dto` that accept JUNK and hand the handler something else */
export const silentDropsOf = async (
  dto: Function,
  where: keyof typeof TYPE,
  sent: unknown = JUNK,
): Promise<string[]> => {
  const drops: string[] = [];
  for (const field of dtoFields(dto, where)) {
    // the pipe's own steps (transform, then validate), but only the errors
    // of this field count: the other (required) fields are absent here
    let out: unknown;
    try {
      out = plainToInstance(dto as never, plainWith(field.name, sent), PIPE_TRANSFORM);
    } catch (error) {
      if (error instanceof HttpException && error.getStatus() === 400) continue;
      throw error;
    }
    const errors = await validate(out as object, PIPE_VALIDATE);
    const top = field.name.split('.')[0].replace(/\[\]$/, '');
    if (errors.some((e) => e.property === top)) continue;
    const got = valueAt(out, field.name);
    if (!carries(got, String(sent))) {
      drops.push(`${dto.name}.${field.name} (${where}) <- ${JSON.stringify(sent)} became ${JSON.stringify(got)}`);
    }
  }
  return drops;
};

describe('request DTOs refuse a value they do not understand; they never drop it (X23)', () => {
  const dtos = requestDtos(__dirname);

  it('finds the request DTOs, the sync-transaction body included', () => {
    expect(dtos.map((d) => d.dto.name)).toEqual(
      expect.arrayContaining(['GetOrderDTO', 'CollectionUpdateDTO', 'SyncTransactionDto']),
    );
  });

  it('a junk string: every field answers 400 or keeps it', async () => {
    const drops: string[] = [];
    for (const { dto, in: where } of dtos) drops.push(...(await silentDropsOf(dto, where)));
    expect(drops).toEqual([]);
  });

  it('a junk number (body JSON): every field answers 400 or keeps it', async () => {
    const drops: string[] = [];
    for (const { dto, in: where } of dtos) {
      if (where !== 'body') continue;
      drops.push(...(await silentDropsOf(dto, where, 987654)));
    }
    expect(drops).toEqual([]);
  });

  it('the check catches the X23 shape (an enum lookup by key that misses)', async () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { Transform } = require('class-transformer');
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { IsOptional, IsString } = require('class-validator');
    enum Kind {
      A = 'a',
    }
    class Hostile {
      kind?: Kind;
    }
    Transform(({ value }) => Kind[value as keyof typeof Kind])(Hostile.prototype, 'kind');
    IsOptional()(Hostile.prototype, 'kind');
    IsString()(Hostile.prototype, 'kind');
    expect(await silentDropsOf(Hostile, 'query')).toEqual([
      `Hostile.kind (query) <- "${JUNK}" became undefined`,
    ]);
  });
});
