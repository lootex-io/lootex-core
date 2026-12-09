/**
 * Review 8 (found by the Z8 structured matrix): `GET
 * contracts/:contractAddress/all-assets` was declared after `GET
 * contracts/:chainId/:contractAddress` in the same controller. Express
 * matches routes in registration order, so every request to the first was
 * answered by the second (a 400 from its DTO): the route was unreachable,
 * and so was the trait-filter SQL behind it, whose 500s the matrix then
 * found.
 *
 * Guard: in every controller, no route is shadowed by a route of the same
 * verb registered EARLIER whose every segment is a parameter or the same
 * literal (`:a/:b` shadows `:x/all-assets`). Declare the more specific route
 * first.
 */
import 'reflect-metadata';
import * as fs from 'fs';
import * as path from 'path';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { RequestMethod } from '@nestjs/common';

const srcDir = path.resolve(__dirname, '../../..');

const controllerFiles = (dir: string): string[] =>
  fs
    .readdirSync(dir, { withFileTypes: true })
    .flatMap((e) => {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) return controllerFiles(full);
      return e.name.endsWith('.controller.ts') ? [full] : [];
    });

const segments = (...parts: string[]) =>
  parts
    .flatMap((p) => p.split('/'))
    .filter(Boolean);

type Route = { verb: string; segments: string[]; handler: string };

/** the routes of each controller, in registration (declaration) order */
const controllers = (): Route[][] =>
  controllerFiles(srcDir).flatMap((file) => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const mod = require(file);
    return Object.values(mod)
      .filter((c): c is Function => typeof c === 'function' && Reflect.getMetadata(PATH_METADATA, c) !== undefined)
      .map((controller) => {
        const prefixes = [].concat(Reflect.getMetadata(PATH_METADATA, controller)) as string[];
        const proto = controller.prototype;
        return Object.getOwnPropertyNames(proto).flatMap((name) => {
          const handler = proto[name];
          if (name === 'constructor' || typeof handler !== 'function') return [];
          const method = Reflect.getMetadata(METHOD_METADATA, handler);
          if (method === undefined) return [];
          const paths = [].concat(Reflect.getMetadata(PATH_METADATA, handler) ?? '') as string[];
          return prefixes.flatMap((p) =>
            paths.map((q) => ({
              verb: RequestMethod[method as RequestMethod],
              segments: segments(p, q),
              handler: `${controller.name}.${name}`,
            })),
          );
        });
      });
  });

const shadows = (earlier: Route, later: Route) =>
  (earlier.verb === later.verb || earlier.verb === 'ALL') &&
  earlier.segments.length === later.segments.length &&
  earlier.segments.join('/') !== later.segments.join('/') &&
  earlier.segments.every((s, i) => s.startsWith(':') || s === later.segments[i]);

export const shadowedRoutes = (routes: Route[]): string[] =>
  routes.flatMap((later, j) =>
    routes
      .slice(0, j)
      .filter((earlier) => shadows(earlier, later))
      .map(
        (earlier) =>
          `${later.verb} /${later.segments.join('/')} (${later.handler}) is shadowed by /${earlier.segments.join('/')} (${earlier.handler}), declared before it`,
      ),
  );

describe('no route is shadowed by an earlier route of its controller', () => {
  it('finds the controllers', () => {
    expect(controllers().flat().length).toBeGreaterThan(40);
  });

  it('every route is reachable', () => {
    expect(controllers().flatMap(shadowedRoutes)).toEqual([]);
  });

  it('the check finds the as-found order of the contract controller', () => {
    const r = (p: string, handler: string): Route => ({ verb: 'GET', segments: segments('api/v3', p), handler });
    expect(
      shadowedRoutes([
        r('contracts/:chainId/:contractAddress', 'getContractInfo'),
        r('contracts/:contractAddress/all-assets', 'getContractAssets'),
      ]),
    ).toHaveLength(1);
  });
});
