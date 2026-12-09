/**
 * Every HTTP route of the server is listed in verification/public-endpoints.md,
 * and that file is the allow-list of routes a stranger may call to change
 * something (R20: an unguarded `GET contracts/clean-repeat` deleted contracts
 * and assets).
 *
 * The test reads the routes from the controllers' Nest metadata (no app is
 * started) and fails when
 *   - a route is missing from the file, or the file lists a route that is gone;
 *   - a route that writes (any non-GET) has no AuthJwtGuard and its row does
 *     not say `public write` with a bound;
 *   - the file's "guarded?" column disagrees with the code.
 * A new unguarded write route therefore fails until somebody writes down in
 * the file what a stranger can change with it and what bounds the work.
 *
 * GET handlers (second review S5): every one is `@ReadOnly()` or
 * `@Refreshes('…')` (common/decorators/http-safety.decorator.ts). A static
 * check (test-support/handler-writes.ts) fails when a `@ReadOnly()` GET can
 * reach a write-capable call, and when any GET can reach a call that acts on
 * a session or destroys state (cookie writes, cancel, delete, sync of a
 * collection, ...): such a handler must be POST / PUT / DELETE. An unguarded
 * `@Refreshes` GET is listed with class `refresh` (or `public write`) and a
 * bound.
 */
import * as fs from 'fs';
import * as path from 'path';
import 'reflect-metadata';
import {
  GUARDS_METADATA,
  METHOD_METADATA,
  PATH_METADATA,
} from '@nestjs/common/constants';
import { RequestMethod } from '@nestjs/common';
import {
  HTTP_SAFETY_METADATA,
  HttpSafety,
} from '@/common/decorators/http-safety.decorator';
import {
  NEVER_ON_GET,
  WriteHit,
  formatHit,
  loadProgram,
  writesReachable,
} from '@/test-support/handler-writes';
import { policyFor } from '@/common/read-only/read-only-context';

type Route = {
  key: string;
  guarded: boolean;
  writes: boolean;
  verb: string;
  className: string;
  handler: string;
  safety?: HttpSafety;
};

const SRC = __dirname;
const DOC = path.resolve(SRC, '../../../verification/public-endpoints.md');

const controllerFiles = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return controllerFiles(full);
    return e.name.endsWith('.controller.ts') ? [full] : [];
  });

const join = (...parts: string[]) =>
  parts
    .flatMap((p) => p.split('/'))
    .filter((p) => p.length > 0)
    .join('/');

// AuthJwtGuard, or the operator token of the operator views (S19)
const isAuthGuard = (guard: unknown) =>
  typeof guard === 'function' &&
  ['AuthJwtGuard', 'OperatorTokenGuard'].includes(guard.name);

const routesInCode = (): Route[] => {
  const routes: Route[] = [];
  for (const file of controllerFiles(SRC)) {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const mod = require(file);
    for (const exported of Object.values(mod)) {
      if (typeof exported !== 'function') continue;
      const prefix = Reflect.getMetadata(PATH_METADATA, exported);
      if (prefix === undefined) continue;
      const classGuards = Reflect.getMetadata(GUARDS_METADATA, exported) ?? [];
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
        const safety: HttpSafety | undefined = Reflect.getMetadata(
          HTTP_SAFETY_METADATA,
          handler,
        );
        const prefixes: string[] = [].concat(prefix);
        const paths: string[] = [].concat(
          Reflect.getMetadata(PATH_METADATA, handler) ?? '',
        );
        for (const p of prefixes) {
          for (const q of paths) {
            const key = `${verb} ${join(p, q)}`;
            routes.push({
              key,
              guarded: guards.some(isAuthGuard),
              writes: verb !== 'GET' || safety?.kind === 'refreshes',
              verb,
              className: (exported as { name: string }).name,
              handler: name,
              safety,
            });
          }
        }
      }
    }
  }
  return routes;
};

type DocRow = {
  key: string;
  guarded: string;
  publicWrite: boolean;
  refresh: boolean;
  bound: string;
  /** "Worst-case work per request" (third review B4) */
  worstCase: string;
};

/** Rows of the table in verification/public-endpoints.md. */
const routesInDoc = (): DocRow[] =>
  fs
    .readFileSync(DOC, 'utf8')
    .split('\n')
    .filter((line) => /^\|\s*(GET|POST|PUT|PATCH|DELETE)\s*\|/.test(line))
    .map((line) => {
      const cells = line
        .split('|')
        .slice(1, -1)
        .map((c) => c.trim());
      const [method, route, guarded, , , bound, worstCase] = cells;
      return {
        key: `${method} ${route.replace(/`/g, '').replace(/^\//, '')}`,
        guarded: guarded.toLowerCase(),
        publicWrite: /public write/i.test(cells[3] ?? ''),
        refresh: /\brefresh\b/i.test(cells[3] ?? ''),
        bound: bound ?? '',
        worstCase: worstCase ?? '',
      };
    });

describe('public endpoints (verification/public-endpoints.md is the allow-list)', () => {
  const code = routesInCode();
  const doc = routesInDoc();
  const docByKey = new Map(doc.map((r) => [r.key, r]));

  it('finds the controllers', () => {
    expect(code.length).toBeGreaterThan(40);
  });

  it('every route in the code is listed in the file, and nothing else', () => {
    const codeKeys = code.map((r) => r.key).sort();
    const docKeys = [...docByKey.keys()].sort();
    expect(codeKeys.filter((k) => !docByKey.has(k))).toEqual([]);
    expect(docKeys.filter((k) => !codeKeys.includes(k))).toEqual([]);
  });

  it('the guarded? column matches the code', () => {
    const wrong = code
      .filter((r) => docByKey.has(r.key))
      .filter((r) => (docByKey.get(r.key).guarded.startsWith('yes')) !== r.guarded)
      .map((r) => `${r.key}: code says ${r.guarded ? 'guarded' : 'unguarded'}`);
    expect(wrong).toEqual([]);
  });

  it('an unguarded route that writes is allow-listed as a public write (or a GET refresh) with a bound', () => {
    const offenders = code
      .filter((r) => r.writes && !r.guarded)
      .filter((r) => {
        const row = docByKey.get(r.key);
        const listed =
          row?.publicWrite || (r.verb === 'GET' && row?.refresh);
        return !row || !listed || row.bound.length < 3;
      })
      .map((r) => r.key);
    expect(offenders).toEqual([]);
  });

  it('every public route states its worst-case work per request (third review B4)', () => {
    const missing = code
      .filter((r) => !r.guarded)
      .filter((r) => (docByKey.get(r.key)?.worstCase ?? '').length < 10)
      .map((r) => r.key);
    expect(missing).toEqual([]);
  });

  describe('GET handlers do not write (second review S5, third review T3)', () => {
    const gets = code.filter((r) => r.verb === 'GET');
    const analysis = loadProgram(SRC);
    const reach = (className: string, handler: string): WriteHit[] =>
      writesReachable(analysis, className, handler);
    const hitsOf = new Map(
      gets.map((r) => [r.key, reach(r.className, r.handler)] as const),
    );

    it('every GET handler says @ReadOnly() or @Refreshes(...)', () => {
      expect(gets.filter((r) => !r.safety).map((r) => r.key)).toEqual([]);
    });

    it('every @Refreshes(...) declares what it may write (tables, Redis keys, maxRows)', () => {
      const undeclared = gets
        .filter((r) => r.safety?.kind === 'refreshes' && !r.safety.writes)
        .map((r) => r.key);
      expect(undeclared).toEqual([]);
    });

    it('a @ReadOnly() GET reaches no write (static check)', () => {
      const offenders = gets
        .filter((r) => r.safety?.kind === 'read-only')
        .flatMap((r) =>
          hitsOf.get(r.key).map((hit) => `${r.key}: ${formatHit(hit)}`),
        );
      expect(offenders).toEqual([]);
    });

    // The static check and the runtime guard agree: every table a GET can
    // reach a write of is one its declaration lets the runtime guard allow
    // (for @ReadOnly: none). Redis keys and SQL passed in as a parameter
    // are not named statically; the runtime guard checks those alone.
    it('every table a GET can write is in its declaration (static = runtime)', () => {
      const offenders = gets.flatMap((r) => {
        const allowed = policyFor(r.safety, r.key).tables;
        return hitsOf
          .get(r.key)
          .filter((hit) => hit.kind === 'db')
          .flatMap((hit) =>
            hit.tables
              .filter((t) => !allowed.has(t))
              .map((t) => `${r.key}: writes ${t} via ${formatHit(hit)}`),
          );
      });
      expect(offenders).toEqual([]);
    });

    // Deletes the type-resolving check (T3) found below declared refreshes,
    // which the name-based check of S5 never reached. Each replaces derived
    // state with a recomputation, inside a @Refreshes whose declaration
    // names the table / key (enforced by the runtime guard). Listed one by
    // one so that any other delete on a GET still fails; reviewed in
    // verification/evidence/2026-12-08-review-fixes-3/notes/W4.md.
    const REFRESH_DELETES: { via: string; call: string; why: string }[] = [
      {
        via: 'ResponseCacheService.delCache',
        call: 'this.client.del',
        why: 'OrderStateService.refreshDerived drops the collection best-listing / best-offer cache entries (cache store, review 7 Y1) after a revalidation changed an order',
      },
      {
        via: 'TraitDao.updateAssetsTraits',
        call: 'this.assetTraitsRepository.destroy',
        why: 'asset import (decision 16) rewrites an asset\'s traits from its metadata',
      },
      {
        via: 'AssetDao.syncOwnershipFromChain',
        call: 'this.assetAsEthAccountRepository.destroy',
        why: 'asset import (decision 16) replaces the stored holders of a token with what the chain says',
      },
      {
        via: 'enqueueUnique',
        call: 'job.remove',
        why: 'review 6 X11: a refresh job of the same key that already completed or failed (kept by older queue options) is removed so it can never block that key; only LootexQueue:<queue>: keys, declared by queueRefresh',
      },
    ];
    const exempt = (r: Route, hit: WriteHit) =>
      r.safety?.kind === 'refreshes' &&
      REFRESH_DELETES.some(
        (e) => hit.path[hit.path.length - 1] === e.via && hit.call === e.call,
      );

    it('no GET reaches a session write or a destructive call', () => {
      const method = (fn: string) => fn.split('.').pop() ?? '';
      const offenders = gets.flatMap((r) =>
        hitsOf
          .get(r.key)
          .filter(
            (hit) =>
              hit.kind === 'cookie' ||
              NEVER_ON_GET.test(hit.name) ||
              hit.path.slice(1).some((fn) => NEVER_ON_GET.test(method(fn))),
          )
          .filter((hit) => !exempt(r, hit))
          .map((hit) => `${r.key}: ${formatHit(hit)}`),
      );
      expect(offenders).toEqual([]);
    });

    it('the static check sees the writes it is meant to see', () => {
      // the handlers that were GETs before S5, now POST
      expect(reach('AuthController', 'signOut')).toEqual([
        expect.objectContaining({ kind: 'cookie', name: 'cookie' }),
      ]);
      expect(
        reach('AssetController', 'syncCollection').some((h) =>
          h.path.includes('AssetService.syncCollection'),
        ),
      ).toBe(true);
      expect(
        reach('AssetController', 'fetchAssets').some((h) =>
          h.path.includes('CacheService.setIfAbsent'),
        ),
      ).toBe(true);
      // round 1: GET collections/:slug wrote rows; T3: explore/assets
      // reached the best-collection-offer refresh through a helper
      expect(
        reach('CollectionController', 'getCollectionInfo').some(
          (h) => h.kind === 'db',
        ),
      ).toBe(true);
    });
  });

  it('removed debug routes stay removed (R20)', () => {
    expect(code.map((r) => r.key)).not.toContain('GET api/v3/contracts/clean-repeat');
  });
});
