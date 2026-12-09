/**
 * Review 4, U20: `GET orders/collection-offer?force=false` forced a rebuild —
 * the raw `@Query('force') force?: boolean` is the string 'false', truthy.
 * The pipe, and a guard over every controller: a single-parameter `@Query('x')`
 * whose declared type is boolean must go through QueryBoolPipe.
 */
import * as fs from 'fs';
import * as path from 'path';
import 'reflect-metadata';
import { HttpException } from '@nestjs/common';
import { ROUTE_ARGS_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { RouteParamtypes } from '@nestjs/common/enums/route-paramtypes.enum';
import { QueryBoolPipe } from './query-bool.pipe';

const SRC = path.join(__dirname, '..', '..');

const controllerFiles = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return controllerFiles(full);
    return e.name.endsWith('.controller.ts') ? [full] : [];
  });

describe('QueryBoolPipe', () => {
  const pipe = new QueryBoolPipe();
  it.each([
    ['true', true],
    [true, true],
    ['1', true],
    ['false', false],
    [false, false],
    ['0', false],
    [undefined, undefined],
    ['', undefined],
  ])('%p -> %p', (input, expected) => {
    expect(pipe.transform(input)).toBe(expected);
  });
  it.each([['2'], ['yes'], ['FALSE '], [['true']], [{}]])('%p -> 400', (input) => {
    expect(() => pipe.transform(input)).toThrow(HttpException);
  });
});

describe('every raw boolean @Query parameter is parsed (U20)', () => {
  it('a single @Query(name) typed boolean has QueryBoolPipe', () => {
    const unparsed: string[] = [];
    for (const file of controllerFiles(SRC)) {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const mod = require(file);
      for (const controller of Object.values(mod)) {
        if (typeof controller !== 'function') continue;
        if (Reflect.getMetadata(PATH_METADATA, controller) === undefined) continue;
        const proto = (controller as { prototype: object }).prototype;
        for (const name of Object.getOwnPropertyNames(proto)) {
          if (name === 'constructor') continue;
          const args: Record<string, { index: number; data?: unknown; pipes?: unknown[] }> =
            Reflect.getMetadata(ROUTE_ARGS_METADATA, controller, name) ?? {};
          const types: Function[] = Reflect.getMetadata('design:paramtypes', proto, name) ?? [];
          for (const [key, arg] of Object.entries(args)) {
            if (Number(key.split(':')[0]) !== RouteParamtypes.QUERY) continue;
            if (arg.data === undefined || types[arg.index] !== Boolean) continue;
            const parsed = (arg.pipes ?? []).some(
              (p) => p === QueryBoolPipe || p instanceof QueryBoolPipe,
            );
            if (!parsed) unparsed.push(`${(controller as Function).name}.${name}(@Query('${arg.data}'))`);
          }
        }
      }
    }
    expect(unparsed).toEqual([]);
  });
});
