import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { COLLECTION, SEAPORT_ADDRESS, apiBaseUrl, chainId } from '../helpers/harness';
import {
  type Answer,
  DISCLOSURE,
  HOSTILE_JSON_VALUES,
  type Probe,
  type Variant,
  apiLogSince,
  hostilePathSegments,
  hostileVariants,
  send,
  sqlErrorsIn,
  wrongTypeVariants,
} from '../helpers/hostile';
import { JSON_VALIDATORS, SCALAR_VALIDATORS, structuredVariants } from '../helpers/structured-variants';

/**
 * Fourth review B2 / U12: every query field, path parameter and body field of
 * every public (unguarded) route, driven with the hostile corpus and with
 * wrong-type shapes (array, nested object, number, boolean, null, duplicate
 * key, 10 kB string; JSON types in a body), one field at a time.
 *
 * The routes and fields are not written here: they come from
 * e2e/fixtures/route-matrix.json, which apps/server/src/route-matrix.spec.ts
 * generates from the controllers' and DTOs' metadata (and fails when the file
 * is stale). A new route or DTO field is therefore probed without anybody
 * adding it to this file; a new REQUIRED query / path field needs a valid
 * sample in SAMPLES below (the first test fails until it has one).
 *
 * No answer may be a 5xx or disclose SQL / a stack, and the API may not log a
 * database error or a TypeError behind a 500. 4xx and results are fine.
 *
 * Write routes (non-GET, and GETs that import / refresh by path) get samples
 * that point at nothing (an address nobody uses, a token id nobody holds), so
 * a probe that passes validation starts no import and changes no fixture.
 * Body probes send only the probed field (plus valid samples of the others
 * where SAMPLES has one): they reach the DTO transforms and validators, which
 * is where U12's 500s were; deeper body handling needs a signed order and is
 * covered by the order scenarios.
 */
type Field = {
  name: string;
  in: 'query' | 'path' | 'body';
  required: boolean;
  type: string;
  validators: string[];
  /** `dto <Class>`, `named` (@Query('x')), `path` */
  declaredBy: string;
};
type Route = {
  key: string;
  verb: string;
  path: string;
  guarded: boolean;
  safety?: string;
  handler: string;
  bodyIsList: boolean;
  fields: Field[];
};

const MATRIX: { routes: Route[] } = JSON.parse(
  fs.readFileSync(path.join(__dirname, '../fixtures/route-matrix.json'), 'utf8'),
);

const CHAIN = String(chainId);
const SHORT_NAME = process.env.NEXT_PUBLIC_CHAIN_SHORT_NAME ?? 'soneium';
const SLUG = `${SHORT_NAME}:${COLLECTION}`;
/** an address no fixture, wallet or contract uses */
const NOBODY = '0x00000000000000000000000000000000000b2b2b';
const ZERO_HASH = `0x${'0'.repeat(64)}`;

/** valid values, by field name (any location) */
const SAMPLES: Record<string, string> = {
  chainId: CHAIN,
  chainShortName: SHORT_NAME,
  contractAddress: COLLECTION,
  collectionSlug: SLUG,
  slug: SLUG,
  slugs: SLUG,
  tokenId: '1',
  limit: '2',
  page: '1',
  username: 'nobody',
  timeRange: 'one_day',
  hash: ZERO_HASH,
  txHash: ZERO_HASH,
  exchangeAddress: SEAPORT_ADDRESS.toLowerCase(),
  address: NOBODY,
  id: '00000000-0000-0000-0000-000000000000',
};

/** routes that write or import: samples that name nothing */
const WRITE_SAMPLES: Record<string, string> = {
  contractAddress: NOBODY,
  walletAddress: NOBODY,
  ownerAddress: NOBODY,
  tokenId: '999999999999',
  slug: `${SHORT_NAME}:${NOBODY}`,
};

/** GETs that import or refresh what the path names (public-endpoints.md: public write) */
const PATH_WRITING_GETS = new Set([
  'GET api/v3/assets/:chainShortName/:contractAddress/:tokenId',
  'GET api/v3/collections/:slug/owner',
]);

const writes = (route: Route) => route.verb !== 'GET' || PATH_WRITING_GETS.has(route.key);
const sampleOf = (route: Route, name: string): string | undefined =>
  (writes(route) ? WRITE_SAMPLES[name] : undefined) ?? SAMPLES[name];

const origin = new URL(apiBaseUrl).origin;
const e = encodeURIComponent;

const pathSegments = (route: Route) =>
  route.path.split('/').filter((s) => s.startsWith(':')).map((s) => s.slice(1));

const urlOf = (route: Route, pathValues: Record<string, string>, query: string[]) => {
  const p = route.path
    .split('/')
    .map((s) => (s.startsWith(':') ? pathValues[s.slice(1)] : s))
    .join('/');
  const q = query.filter(Boolean).join('&');
  return `${origin}/${p}${q ? `?${q}` : ''}`;
};

/** body JSON with `name` (`a`, `a[].b`, `a.b`) set to `value` */
const bodyWith = (route: Route, name: string, value: unknown): unknown => {
  const set = (target: Record<string, unknown>, parts: string[]) => {
    const [head, ...rest] = parts;
    if (rest.length === 0) {
      target[head] = value;
      return;
    }
    const list = head.endsWith('[]');
    const key = list ? head.slice(0, -2) : head;
    const child: Record<string, unknown> = {};
    target[key] = list ? [child] : child;
    set(child, rest);
  };
  const body: Record<string, unknown> = {};
  for (const f of route.fields) {
    if (f.in !== 'body' || f.name.includes('.') || f.name === name.split(/[.[]/)[0]) continue;
    const sample = sampleOf(route, f.name);
    if (sample !== undefined) body[f.name] = sample;
  }
  set(body, name.split('.'));
  return route.bodyIsList ? [body] : body;
};

const probesOf = (route: Route): Probe[] => {
  const probes: Probe[] = [];
  const segments = pathSegments(route);
  const validPath = Object.fromEntries(segments.map((s) => [s, e(sampleOf(route, s) ?? 'x')]));
  const queryFields = route.fields.filter((f) => f.in === 'query');
  const bodyFields = route.fields.filter((f) => f.in === 'body');
  const baseQuery = (without: string) =>
    queryFields
      .filter((f) => f.name !== without && f.required && sampleOf(route, f.name) !== undefined)
      .map((f) => `${e(f.name)}=${e(sampleOf(route, f.name) as string)}`);
  const validBody = bodyFields.length > 0 ? JSON.stringify(route.bodyIsList ? [{}] : {}) : undefined;

  for (const f of queryFields) {
    const variants: Variant[] = [
      ...hostileVariants(f.name),
      ...wrongTypeVariants(f.name, sampleOf(route, f.name)),
    ];
    for (const v of variants) {
      probes.push({
        method: route.verb,
        url: urlOf(route, validPath, [...baseQuery(f.name), v.query]),
        label: `query ${f.name}: ${v.label}`,
        json: validBody,
      });
    }
  }
  for (const segment of segments) {
    for (const v of hostilePathSegments()) {
      probes.push({
        method: route.verb,
        url: urlOf(route, { ...validPath, [segment]: v.query }, baseQuery('')),
        label: `path ${segment}: ${v.label}`,
        json: validBody,
      });
    }
  }
  const url = urlOf(route, validPath, baseQuery(''));
  for (const f of bodyFields) {
    for (const [label, value] of HOSTILE_JSON_VALUES) {
      probes.push({
        method: route.verb,
        url,
        label: `body ${f.name}: ${label}`,
        json: JSON.stringify(bodyWith(route, f.name, value)),
      });
    }
    if (!f.name.includes('.')) {
      // a duplicate key: JSON.parse keeps the last one
      probes.push({
        method: route.verb,
        url,
        label: `body ${f.name}: duplicate key`,
        json: `${route.bodyIsList ? '[' : ''}{${JSON.stringify(f.name)}:"x",${JSON.stringify(f.name)}:{"a":[1]}}${route.bodyIsList ? ']' : ''}`,
      });
    }
  }
  if (bodyFields.length > 0 || route.verb !== 'GET') {
    for (const [label, raw] of [
      ['malformed', '{'],
      ['top-level null', 'null'],
      ['top-level number', '1'],
      ['top-level string', '"x"'],
      ['top-level array', '[1,2]'],
      ['top-level object', '{"a":{"b":1}}'],
      ['list of null', '[null]'],
    ] as const) {
      probes.push({ method: route.verb, url, label: `body: ${label}`, json: raw });
    }
  }
  return probes;
};

const PUBLIC = MATRIX.routes.filter((r) => !r.guarded);

/** route x JSON-valued field: the structured variants of the field's shape */
const structuredProbes = PUBLIC.flatMap((route) =>
  route.fields
    .filter((f) => f.in === 'query')
    .flatMap((f) =>
      f.validators.flatMap((validator) => {
        const variants = structuredVariants(validator);
        if (!variants) return [];
        const valid = Object.fromEntries(pathSegments(route).map((s) => [s, e(sampleOf(route, s) ?? 'x')]));
        const base = route.fields
          .filter((g) => g.in === 'query' && g.name !== f.name && g.required && sampleOf(route, g.name) !== undefined)
          .map((g) => `${e(g.name)}=${e(sampleOf(route, g.name) as string)}`);
        return [
          {
            key: `${route.key} ?${f.name} (${validator})`,
            probes: variants.map(
              (v): Probe => ({
                method: route.verb,
                url: urlOf(route, valid, [...base, `${e(f.name)}=${e(v.json)}`]),
                label: `query ${f.name} structured: ${v.label} :: ${v.json.slice(0, 120)}`,
              }),
            ),
          },
        ];
      }),
    ),
);

const countBy = (answers: Answer[]) =>
  answers.reduce<Record<number, number>>((acc, a) => {
    acc[a.status] = (acc[a.status] ?? 0) + 1;
    return acc;
  }, {});

const bad = (answers: Answer[]) =>
  answers
    .filter((a) => a.status >= 500 || DISCLOSURE.test(a.body))
    .map((a) => `${a.status} ${a.label} :: ${a.body.slice(0, 160)}`);

describe('27. route x parameter matrix: hostile and wrong-type input on every public route field', () => {
  it('the matrix covers the public routes, and every required query / path field has a sample', () => {
    expect(PUBLIC.length).toBeGreaterThan(40);
    const missing = PUBLIC.flatMap((r) =>
      r.fields
        .filter((f) => f.in !== 'body' && f.required && sampleOf(r, f.name) === undefined)
        .filter((f) => f.in !== 'path' || pathSegments(r).includes(f.name))
        .map((f) => `${r.key}: ${f.in} ${f.name}`),
    );
    expect(missing).toEqual([]);
  });

  // U12: the global pipe refuses a query key the DTO does not declare
  // (`GET accounts?foo=1` answered the first account in the table)
  it('an undeclared query key is a 400 on every public GET whose query is a DTO', async () => {
    const routes = PUBLIC.filter(
      (r) => r.verb === 'GET' && r.fields.some((f) => f.in === 'query' && f.declaredBy.startsWith('dto ')),
    );
    expect(routes.map((r) => r.key)).toContain('GET api/v3/accounts');
    const probes = routes.map((route) => {
      const valid = Object.fromEntries(
        pathSegments(route).map((s) => [s, e(sampleOf(route, s) ?? 'x')]),
      );
      const base = route.fields
        .filter((f) => f.in === 'query' && f.required && sampleOf(route, f.name) !== undefined)
        .map((f) => `${e(f.name)}=${e(sampleOf(route, f.name) as string)}`);
      return { method: 'GET', url: urlOf(route, valid, [...base, 'foo=1']), label: route.key };
    });
    const answers = await send(probes);
    expect(answers.filter((a) => a.status !== 400).map((a) => `${a.status} ${a.label}`)).toEqual([]);
  });

  // Review 8, CLASS C(i) / Z8: a JSON-valued parameter is probed with
  // STRUCTURED variants generated from the shape its validator is derived
  // from (helpers/structured-variants.ts); a validator nobody classified
  // fails here, so a new JSON-valued parameter cannot go unprobed.
  it('every validator in the matrix is classified as scalar or JSON-valued (with a shape)', () => {
    const known = new Set([...SCALAR_VALIDATORS, ...JSON_VALIDATORS]);
    const unknown = [
      ...new Set(MATRIX.routes.flatMap((r) => r.fields.flatMap((f) => f.validators)).filter((v) => !known.has(v))),
    ];
    expect(unknown).toEqual([]);
    expect(structuredProbes.length).toBeGreaterThan(0);
  });

  for (const route of PUBLIC) {
    const probes = probesOf(route);
    if (probes.length === 0) continue;
    it(`${route.key} (${probes.length} probes)`, async () => {
      const since = new Date().toISOString();
      const answers = await send(probes);
      const logged = sqlErrorsIn(apiLogSince(since), 500);
      // ROUTE_MATRIX_REPORT=<file>: every finding as one JSON line (vitest
      // folds failures with the same message, so the console shows a few)
      if (process.env.ROUTE_MATRIX_REPORT) {
        fs.appendFileSync(
          process.env.ROUTE_MATRIX_REPORT,
          `${JSON.stringify({ route: route.key, responses: bad(answers), apiLog: logged, statuses: countBy(answers) })}\n`,
        );
      }
      expect({ route: route.key, responses: bad(answers), apiLog: logged }).toEqual({
        route: route.key,
        responses: [],
        apiLog: [],
      });
    });
  }
});

describe('27b. route x JSON-valued parameter: structured variants from the validator shape (review 8, Z8)', () => {
  for (const { key, probes } of structuredProbes) {
    it(`${key} (${probes.length} structured variants)`, async () => {
      const since = new Date().toISOString();
      const answers = await send(probes);
      const logged = sqlErrorsIn(apiLogSince(since), 500);
      if (process.env.ROUTE_MATRIX_REPORT) {
        fs.appendFileSync(
          process.env.ROUTE_MATRIX_REPORT,
          `${JSON.stringify({ route: key, structured: true, variants: probes.length, responses: bad(answers), apiLog: logged, statuses: countBy(answers) })}\n`,
        );
      }
      // the valid value must reach the handler (a route another route
      // shadows, or a sample the DTO refuses, would make every variant a 400
      // and prove nothing)
      const valid = answers.filter((a) => a.label.includes('structured: valid ::'));
      expect({ route: key, responses: bad(answers), apiLog: logged, valid: valid.map((a) => a.status) }).toEqual({
        route: key,
        responses: [],
        apiLog: [],
        valid: [200],
      });
    });
  }
});
