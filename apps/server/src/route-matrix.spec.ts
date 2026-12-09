/**
 * Fourth review B2: e2e/fixtures/route-matrix.json is the route x parameter
 * matrix the hostile-input e2e (e2e/tests/27-route-matrix.test.ts) drives.
 * It is generated from the code (test-support/route-matrix.ts); this test
 * fails when the committed file is stale, so a new route or DTO field can not
 * stay out of the e2e. Regenerate with
 *   UPDATE_ROUTE_MATRIX=1 pnpm --filter @lootex-core/server test -- route-matrix
 */
import * as fs from 'fs';
import {
  MATRIX_FILE,
  dtoFields,
  renderMatrix,
  routeMatrix,
} from '@/test-support/route-matrix';

describe('route x parameter matrix (B2)', () => {
  const routes = routeMatrix(__dirname);
  const rendered = renderMatrix(routes);

  if (process.env.UPDATE_ROUTE_MATRIX === '1') {
    fs.writeFileSync(MATRIX_FILE, rendered);
  }

  it('finds the routes and their fields', () => {
    expect(routes.length).toBeGreaterThan(40);
    const accounts = routes.find((r) => r.key === 'GET api/v3/accounts');
    expect(accounts?.fields.map((f) => `${f.in} ${f.name}`)).toEqual([
      'query username',
      'query walletAddress',
    ]);
    const createOrder = routes.find((r) => r.key === 'POST api/v3/orders');
    const names = createOrder?.fields.map((f) => f.name) ?? [];
    expect(names).toEqual(
      expect.arrayContaining(['offerer', 'exchangeAddress', 'offer[].token', 'consideration[].recipient']),
    );
    expect(routes.find((r) => r.key === 'POST api/v3/orders/bulk')?.bodyIsList).toBe(true);
    // named parameters and path segments
    const offer = routes.find((r) => r.key === 'GET api/v3/orders/collection-offer');
    expect(offer?.fields.map((f) => f.name)).toEqual(['force', 'slug']);
    const contract = routes.find((r) => r.key === 'GET api/v3/contracts/:chainId/:contractAddress');
    expect(contract?.fields.filter((f) => f.in === 'path').map((f) => f.name)).toEqual([
      'chainId',
      'contractAddress',
    ]);
  });

  it('a field added to a DTO is in the matrix', () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { IsOptional, IsString } = require('class-validator');
    class Added {
      extra?: string;
    }
    IsOptional()(Added.prototype, 'extra');
    IsString()(Added.prototype, 'extra');
    expect(dtoFields(Added, 'query')).toEqual([
      {
        name: 'extra',
        in: 'query',
        required: false,
        type: 'unknown',
        validators: ['isString'],
        declaredBy: 'dto Added',
      },
    ]);
  });

  it('a @Param() DTO declares every path parameter (the global pipe forbids undeclared fields: U12)', () => {
    const missing = routes.flatMap((r) => {
      const path = r.fields.filter((f) => f.in === 'path');
      const dtoDeclared = path.some((f) => f.declaredBy.startsWith('dto '));
      return dtoDeclared
        ? path.filter((f) => f.declaredBy === 'path').map((f) => `${r.key}: :${f.name}`)
        : [];
    });
    expect(missing).toEqual([]);
  });

  it('e2e/fixtures/route-matrix.json is up to date', () => {
    const committed = fs.existsSync(MATRIX_FILE) ? fs.readFileSync(MATRIX_FILE, 'utf8') : '';
    // on a mismatch: UPDATE_ROUTE_MATRIX=1 pnpm --filter @lootex-core/server test -- route-matrix
    expect(committed).toEqual(rendered);
  });
});
