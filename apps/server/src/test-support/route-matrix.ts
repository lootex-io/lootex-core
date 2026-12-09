import * as fs from 'fs';
import * as path from 'path';
import 'reflect-metadata';
import {
  GUARDS_METADATA,
  METHOD_METADATA,
  PATH_METADATA,
  ROUTE_ARGS_METADATA,
} from '@nestjs/common/constants';
import { RequestMethod } from '@nestjs/common';
import { RouteParamtypes } from '@nestjs/common/enums/route-paramtypes.enum';
import { getMetadataStorage } from 'class-validator';
import { defaultMetadataStorage } from 'class-transformer/cjs/storage';
import { HTTP_SAFETY_METADATA } from '@/common/decorators/http-safety.decorator';

/**
 * The route x parameter matrix of the HTTP API (fourth review B2 / U12).
 *
 * Read from the controllers' Nest metadata and the DTO classes' metadata
 * (class-validator, class-transformer, @nestjs/swagger, design types); no
 * app is started and no database is needed. Every query field, path
 * parameter and body field of every route is listed, so a route or a DTO
 * field added to the code is in the matrix without anybody writing it down.
 *
 * `route-matrix.spec.ts` compares it with the committed
 * `e2e/fixtures/route-matrix.json` (stale = red; `UPDATE_ROUTE_MATRIX=1`
 * rewrites it), and `e2e/tests/27-route-matrix.test.ts` drives every field of
 * every public route of that file with the hostile corpus and wrong-type
 * shapes against the running API.
 */

export type FieldLocation = 'query' | 'path' | 'body';

export type MatrixField = {
  /** `a`, or `a[].b` for a field of the objects in the list `a` */
  name: string;
  in: FieldLocation;
  /** no @IsOptional() (a named @Query('x') / @Body('x') counts as optional) */
  required: boolean;
  /** design type name: String, Number, Boolean, Array, Object, a class, ... */
  type: string;
  /** class-validator constraint names, sorted */
  validators: string[];
  /** `dto <Class>` (a DTO field), `named` (@Query('x') ...), `path` (a path segment nobody declares) */
  declaredBy: string;
};

export type MatrixRoute = {
  /** e.g. `GET api/v3/accounts/:username` (as public-endpoints.md) */
  key: string;
  verb: string;
  path: string;
  /** AuthJwtGuard / OperatorTokenGuard */
  guarded: boolean;
  /** `read-only` | `refreshes` | undefined (non-GET) */
  safety?: string;
  handler: string;
  /** the body is a JSON list of the DTO (ParseArrayPipe) */
  bodyIsList: boolean;
  fields: MatrixField[];
};

const AUTH_GUARDS = ['AuthJwtGuard', 'OperatorTokenGuard'];

const controllerFiles = (dir: string): string[] =>
  fs
    .readdirSync(dir, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name))
    .flatMap((e) => {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) return controllerFiles(full);
      return e.name.endsWith('.controller.ts') ? [full] : [];
    });

const join = (...parts: string[]) =>
  parts
    .flatMap((p) => p.split('/'))
    .filter((p) => p.length > 0)
    .join('/');

const PRIMITIVES: unknown[] = [Object, String, Number, Boolean, Array];

const typeName = (t: unknown) =>
  typeof t === 'function' ? (t as { name: string }).name || 'anonymous' : 'unknown';

/** class-transformer's per-class maps, inherited ones included */
const transformerProps = (dto: Function): string[] => {
  const storage = defaultMetadataStorage as unknown as Record<
    string,
    Map<Function, Map<string, unknown>>
  >;
  const names = new Set<string>();
  for (
    let target: Function | null = dto;
    target && target !== Object && target !== Function.prototype;
    target = Object.getPrototypeOf(target)
  ) {
    for (const map of ['_typeMetadatas', '_transformMetadatas', '_exposeMetadatas']) {
      for (const prop of storage[map]?.get(target)?.keys() ?? []) names.add(prop);
    }
  }
  return [...names];
};

const nestedTypeOf = (dto: Function, prop: string): Function | undefined => {
  const meta = defaultMetadataStorage.findTypeMetadata(dto, prop);
  const t = meta?.typeFunction?.();
  return typeof t === 'function' && !PRIMITIVES.includes(t) ? t : undefined;
};

/** Every field of a DTO class (and of the DTOs nested in it, as `a[].b` / `a.b`). */
export const dtoFields = (
  dto: Function,
  where: FieldLocation,
  prefix = '',
  seen: Function[] = [],
): MatrixField[] => {
  if (seen.includes(dto) || seen.length > 3) return [];
  const validation = getMetadataStorage().getTargetValidationMetadatas(
    dto,
    undefined as unknown as string,
    true,
    false,
  );
  const swagger: string[] =
    Reflect.getMetadata('swagger/apiModelPropertiesArray', dto.prototype) ?? [];
  const names = new Set<string>([
    ...validation.map((m) => m.propertyName),
    ...swagger.map((s) => s.replace(/^:/, '')),
    ...transformerProps(dto),
  ]);
  const fields: MatrixField[] = [];
  for (const name of [...names].sort()) {
    const own = validation.filter((m) => m.propertyName === name);
    const declared = Reflect.getMetadata('design:type', dto.prototype, name);
    const isList =
      declared === Array || own.some((m) => m.name === 'isArray' || m.each);
    const fullName = `${prefix}${name}`;
    fields.push({
      name: fullName,
      in: where,
      required: !own.some((m) => m.name === 'isOptional'),
      type: typeName(declared),
      validators: [
        ...new Set(own.map((m) => m.name ?? m.type).filter((n) => n !== 'isOptional')),
      ].sort(),
      declaredBy: `dto ${dto.name}`,
    });
    const nested = own.some((m) => m.type === 'nestedValidation')
      ? nestedTypeOf(dto, name)
      : undefined;
    if (nested) {
      fields.push(
        ...dtoFields(nested, where, `${fullName}${isList ? '[]' : ''}.`, [...seen, dto]),
      );
    }
  }
  return fields;
};

const LOCATION: Partial<Record<RouteParamtypes, FieldLocation>> = {
  [RouteParamtypes.QUERY]: 'query',
  [RouteParamtypes.PARAM]: 'path',
  [RouteParamtypes.BODY]: 'body',
};

type RouteArg = { index: number; data?: unknown; pipes?: unknown[] };

const handlerFields = (
  controller: Function,
  handlerName: string,
  routePath: string,
): { fields: MatrixField[]; bodyIsList: boolean } => {
  const proto = controller.prototype;
  const args: Record<string, RouteArg> =
    Reflect.getMetadata(ROUTE_ARGS_METADATA, controller, handlerName) ?? {};
  const types: unknown[] =
    Reflect.getMetadata('design:paramtypes', proto, handlerName) ?? [];
  const fields: MatrixField[] = [];
  let bodyIsList = false;
  for (const [key, arg] of Object.entries(args)) {
    const where = LOCATION[Number(key.split(':')[0]) as RouteParamtypes];
    if (!where) continue;
    const type = types[arg.index];
    if (typeof arg.data === 'string') {
      fields.push({
        name: arg.data,
        in: where,
        required: where === 'path',
        type: typeName(type),
        validators: (arg.pipes ?? []).map((p) => typeName((p as object)?.constructor ?? p)),
        declaredBy: 'named',
      });
      continue;
    }
    const listPipe = (arg.pipes ?? []).find(
      (p) => typeName((p as object)?.constructor) === 'ParseArrayPipe',
    ) as { options?: { items?: Function } } | undefined;
    const dto = listPipe?.options?.items ?? type;
    if (listPipe) bodyIsList = true;
    if (typeof dto === 'function' && !PRIMITIVES.includes(dto)) {
      fields.push(...dtoFields(dto as Function, where));
    }
  }
  // path parameters the handler does not read are still parameters
  for (const segment of routePath.split('/')) {
    if (segment.startsWith(':')) {
      fields.push({
        name: segment.slice(1),
        in: 'path',
        required: true,
        type: 'String',
        validators: [],
        declaredBy: 'path',
      });
    }
  }
  const unique = new Map<string, MatrixField>();
  for (const f of fields) {
    const id = `${f.in} ${f.name}`;
    const known = unique.get(id);
    // a DTO's / named parameter's description wins over the bare path segment
    if (!known || known.declaredBy === 'path') unique.set(id, f);
  }
  const order = { path: 0, query: 1, body: 2 };
  return {
    fields: [...unique.values()].sort(
      (a, b) => order[a.in] - order[b.in] || a.name.localeCompare(b.name),
    ),
    bodyIsList,
  };
};

export type RequestDto = {
  dto: Function;
  in: FieldLocation;
  /** the body is a list of it (ParseArrayPipe) */
  list: boolean;
  users: string[];
};

/** Every DTO class a handler takes whole (@Query() / @Param() / @Body(), list items included). */
export const requestDtos = (srcDir: string): RequestDto[] => {
  const found = new Map<string, RequestDto>();
  for (const file of controllerFiles(srcDir)) {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const mod = require(file);
    for (const controller of Object.values(mod)) {
      if (typeof controller !== 'function') continue;
      if (Reflect.getMetadata(PATH_METADATA, controller) === undefined) continue;
      const proto = (controller as { prototype: object }).prototype;
      for (const name of Object.getOwnPropertyNames(proto)) {
        if (name === 'constructor') continue;
        const args: Record<string, RouteArg> =
          Reflect.getMetadata(ROUTE_ARGS_METADATA, controller, name) ?? {};
        const types: unknown[] = Reflect.getMetadata('design:paramtypes', proto, name) ?? [];
        for (const [key, arg] of Object.entries(args)) {
          const where = LOCATION[Number(key.split(':')[0]) as RouteParamtypes];
          if (!where || typeof arg.data === 'string') continue;
          const listPipe = (arg.pipes ?? []).find(
            (p) => typeName((p as object)?.constructor) === 'ParseArrayPipe',
          ) as { options?: { items?: Function } } | undefined;
          const dto = listPipe?.options?.items ?? types[arg.index];
          if (typeof dto !== 'function' || PRIMITIVES.includes(dto)) continue;
          const id = `${where} ${(dto as Function).name} ${!!listPipe}`;
          const entry = found.get(id) ?? { dto: dto as Function, in: where, list: !!listPipe, users: [] };
          entry.users.push(`${(controller as Function).name}.${name}`);
          found.set(id, entry);
        }
      }
    }
  }
  return [...found.values()];
};

export type ListBodyPipe = {
  /** `Controller.handler` */
  handler: string;
  /** the ParseArrayPipe instance the route runs on its body */
  pipe: { transform: (value: unknown, metadata: unknown) => Promise<unknown>; options?: Record<string, unknown> };
  items?: Function;
};

/**
 * Every ParseArrayPipe a handler runs on a request argument (review 5, V14):
 * a JSON-list body is validated by its own pipe, not by the global
 * RequestValidationPipe (which skips arrays), so its options must say
 * whitelist + forbidNonWhitelisted themselves.
 */
export const listBodyPipes = (srcDir: string): ListBodyPipe[] => {
  const found: ListBodyPipe[] = [];
  for (const file of controllerFiles(srcDir)) {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const mod = require(file);
    for (const controller of Object.values(mod)) {
      if (typeof controller !== 'function') continue;
      if (Reflect.getMetadata(PATH_METADATA, controller) === undefined) continue;
      const proto = (controller as { prototype: object }).prototype;
      for (const name of Object.getOwnPropertyNames(proto)) {
        if (name === 'constructor') continue;
        const args: Record<string, RouteArg> =
          Reflect.getMetadata(ROUTE_ARGS_METADATA, controller, name) ?? {};
        for (const arg of Object.values(args)) {
          for (const pipe of arg.pipes ?? []) {
            if (typeName((pipe as object)?.constructor) !== 'ParseArrayPipe') continue;
            const p = pipe as ListBodyPipe['pipe'] & { options?: { items?: Function } };
            found.push({
              handler: `${(controller as Function).name}.${name}`,
              pipe: p,
              items: p.options?.items,
            });
          }
        }
      }
    }
  }
  return found;
};

/** Every route of the server's controllers under `srcDir`, with its fields. */
export const routeMatrix = (srcDir: string): MatrixRoute[] => {
  const routes: MatrixRoute[] = [];
  for (const file of controllerFiles(srcDir)) {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const mod = require(file);
    for (const exported of Object.values(mod)) {
      if (typeof exported !== 'function') continue;
      const prefix = Reflect.getMetadata(PATH_METADATA, exported);
      if (prefix === undefined) continue;
      const classGuards: unknown[] = Reflect.getMetadata(GUARDS_METADATA, exported) ?? [];
      const proto = (exported as { prototype: object }).prototype;
      for (const name of Object.getOwnPropertyNames(proto)) {
        const handler = (proto as Record<string, unknown>)[name];
        if (typeof handler !== 'function' || name === 'constructor') continue;
        const method = Reflect.getMetadata(METHOD_METADATA, handler);
        if (method === undefined) continue;
        const guards = [
          ...classGuards,
          ...(Reflect.getMetadata(GUARDS_METADATA, handler) ?? []),
        ];
        const verb = RequestMethod[method as RequestMethod];
        const safety = Reflect.getMetadata(HTTP_SAFETY_METADATA, handler)?.kind;
        for (const p of [].concat(prefix) as string[]) {
          for (const q of [].concat(Reflect.getMetadata(PATH_METADATA, handler) ?? '') as string[]) {
            const routePath = join(p, q);
            routes.push({
              key: `${verb} ${routePath}`,
              verb,
              path: routePath,
              guarded: guards.some(
                (g) => typeof g === 'function' && AUTH_GUARDS.includes(g.name),
              ),
              ...(safety ? { safety } : {}),
              handler: `${(exported as Function).name}.${name}`,
              ...handlerFields(exported as Function, name, routePath),
            });
          }
        }
      }
    }
  }
  return routes.sort((a, b) => a.key.localeCompare(b.key));
};

export const MATRIX_FILE = path.resolve(
  __dirname,
  '../../../../e2e/fixtures/route-matrix.json',
);

export const renderMatrix = (routes: MatrixRoute[]) =>
  `${JSON.stringify(
    {
      generatedBy:
        'apps/server/src/route-matrix.spec.ts (UPDATE_ROUTE_MATRIX=1 pnpm --filter @lootex-core/server test -- route-matrix)',
      routes,
    },
    null,
    2,
  )}\n`;
