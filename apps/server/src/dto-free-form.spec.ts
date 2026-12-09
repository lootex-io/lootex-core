/**
 * Second review S1, generalised: no request DTO has a free-form array or
 * object field. `GetOrderDTO.sortBy` was `@IsArray()` only and went straight
 * into Sequelize `order:`; any such field can carry nested arrays / objects
 * from the query string (`a[0][b]=…`) into a query option.
 *
 * The test finds every DTO class a controller handler takes (@Body / @Query /
 * @Param, from Nest's route-argument metadata and the parameter types) and,
 * through class-validator's metadata, fails for a property whose declared type
 * is an array or an object (`any`, `unknown`, unions, `Record<…>`, Sequelize
 * `Order`, …) unless its elements / value are constrained: `@ValidateNested`,
 * or an `each: true` validator / `@IsIn` / `@IsEnum` / a type validator.
 */
import * as fs from 'fs';
import * as path from 'path';
import 'reflect-metadata';
import { ROUTE_ARGS_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { RouteParamtypes } from '@nestjs/common/enums/route-paramtypes.enum';
import { getMetadataStorage } from 'class-validator';
import type { ValidationMetadata } from 'class-validator/types/metadata/ValidationMetadata';

const SRC = __dirname;

const controllerFiles = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return controllerFiles(full);
    return e.name.endsWith('.controller.ts') ? [full] : [];
  });

const REQUEST_PARAMS = new Set([
  RouteParamtypes.BODY,
  RouteParamtypes.QUERY,
  RouteParamtypes.PARAM,
]);

/** DTO classes the handlers take whole (@Body() dto: X, @Query() q: X, @Param() p: X). */
const requestDtos = (): Map<Function, string[]> => {
  const dtos = new Map<Function, string[]>();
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
          const kind = Number(key.split(':')[0]) as RouteParamtypes;
          if (!REQUEST_PARAMS.has(kind) || arg.data !== undefined) continue;
          const type = types[arg.index];
          if (!type || [Object, String, Number, Boolean, Array].includes(type as any)) continue;
          const users = dtos.get(type) ?? [];
          users.push(`${(controller as Function).name}.${name}`);
          dtos.set(type, users);
        }
      }
    }
  }
  return dtos;
};

/** Validators that pin down what an element / value may be. */
const CONSTRAINING = new Set([
  'isIn',
  'isEnum',
  'isString',
  'isNumber',
  'isInt',
  'isBoolean',
  'isNumberString',
  'isEthereumAddress',
  'matches',
  'isStoredUrl',
  'isDateString',
  'isUUID',
  'isHexadecimal',
  'isTraitsQueryList',
  'isTraitQuery',
]);

/** validators that check a whole list, element by element */
const WHOLE_LIST = new Set(['isTraitsQueryList']);

const constrains = (m: ValidationMetadata) =>
  CONSTRAINING.has(m.name ?? '') || m.type === 'nestedValidation';

/** Free-form fields of one DTO class (and the DTO classes nested in it). */
const freeFormFields = (dto: Function, seen = new Set<Function>()): string[] => {
  if (seen.has(dto)) return [];
  seen.add(dto);
  const metadata = getMetadataStorage().getTargetValidationMetadatas(
    dto,
    undefined as unknown as string,
    true,
    false,
  );
  const byProperty = new Map<string, ValidationMetadata[]>();
  // properties with no validator at all are seen through their Swagger
  // declaration (they reach the handler unchecked)
  const swagger: string[] =
    Reflect.getMetadata('swagger/apiModelPropertiesArray', dto.prototype) ?? [];
  for (const name of swagger) byProperty.set(name.replace(/^:/, ''), []);
  for (const m of metadata) {
    byProperty.set(m.propertyName, [...(byProperty.get(m.propertyName) ?? []), m]);
  }
  const problems: string[] = [];
  for (const [property, validators] of byProperty) {
    const declared = Reflect.getMetadata('design:type', dto.prototype, property);
    const isArray =
      declared === Array || validators.some((m) => m.name === 'isArray');
    const isObject = declared === Object || declared === undefined;
    if (!isArray && !isObject) continue;
    const ok = isArray
      ? validators.some(
          (m) =>
            constrains(m) &&
            (m.each || m.type === 'nestedValidation' || WHOLE_LIST.has(m.name ?? '')),
        )
      : validators.some(constrains);
    if (!ok) {
      problems.push(`${dto.name}.${property} (${isArray ? 'array' : 'object'})`);
    }
  }
  return problems;
};

describe('request DTOs have no free-form array / object field (S1)', () => {
  const dtos = requestDtos();

  it('finds the request DTOs', () => {
    expect(dtos.size).toBeGreaterThan(20);
    expect([...dtos.keys()].map((d) => d.name)).toContain('GetOrderDTO');
  });

  it('every array / object field is constrained', () => {
    const problems = [...dtos.keys()].flatMap((dto) => freeFormFields(dto));
    expect(problems).toEqual([]);
  });

  it('the check catches the S1 shape (an @IsArray()-only field typed as Sequelize Order)', () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { IsArray, IsOptional } = require('class-validator');
    class Hostile {
      sortBy?: unknown;
    }
    IsArray()(Hostile.prototype, 'sortBy');
    IsOptional()(Hostile.prototype, 'sortBy');
    Reflect.defineMetadata('design:type', Object, Hostile.prototype, 'sortBy');
    expect(freeFormFields(Hostile)).toEqual(['Hostile.sortBy (array)']);
  });
});
