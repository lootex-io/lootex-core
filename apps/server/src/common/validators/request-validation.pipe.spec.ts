/**
 * Fourth review U12: the global pipe refuses fields a DTO does not declare,
 * except on DTOs marked @AllowUnknownFields(reason) — listed here, so adding
 * one is a reviewed change.
 */
import 'reflect-metadata';
import { HttpException } from '@nestjs/common';
import { IsOptional, IsString, ValidateNested } from 'class-validator';
import { Type } from 'class-transformer';
import {
  ALLOW_UNKNOWN_FIELDS,
  AllowUnknownFields,
  RequestValidationPipe,
} from './request-validation.pipe';
import { requestDtos } from '@/test-support/route-matrix';

/** DTOs whose unknown fields are dropped instead of refused, and why */
const KNOWN_EXCEPTIONS: string[] = [];

class Inner {
  @IsString()
  name: string;
}
class Strict {
  @IsOptional()
  @IsString()
  username?: string;

  @IsOptional()
  @ValidateNested()
  @Type(() => Inner)
  inner?: Inner;
}
@AllowUnknownFields('test')
class Lenient {
  @IsOptional()
  @IsString()
  username?: string;
}

const pipe = new RequestValidationPipe();
const run = (metatype: Function, value: unknown) =>
  pipe.transform(value, { type: 'query', metatype: metatype as never, data: undefined });

describe('RequestValidationPipe (U12)', () => {
  it('refuses an unknown field, also in a nested DTO', async () => {
    for (const value of [{ foo: '1' }, { username: 'a', foo: '1' }, { inner: { name: 'x', foo: 1 } }]) {
      const error = await run(Strict, value).catch((e) => e);
      expect(error).toBeInstanceOf(HttpException);
      expect((error as HttpException).getStatus()).toBe(400);
    }
    expect(await run(Strict, { username: 'a' })).toEqual(Object.assign(new Strict(), { username: 'a' }));
  });

  it('drops (never passes on) an unknown field of an @AllowUnknownFields DTO', async () => {
    const out = await run(Lenient, { username: 'a', foo: '1' });
    expect(out).toEqual(Object.assign(new Lenient(), { username: 'a' }));
    expect('foo' in (out as object)).toBe(false);
  });

  it('the exceptions are exactly the listed ones', () => {
    const marked = requestDtos(`${__dirname}/../..`)
      .filter((d) => Reflect.getMetadata(ALLOW_UNKNOWN_FIELDS, d.dto))
      .map((d) => d.dto.name);
    expect([...new Set(marked)].sort()).toEqual(KNOWN_EXCEPTIONS);
  });
});
