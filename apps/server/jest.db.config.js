/* eslint-disable @typescript-eslint/no-var-requires */
// Tests that need a real Postgres (`*.dbtest.ts`): row races, the order-state
// trigger. Run with `pnpm test:db` against a migrated database, normally the
// e2e stack's (`e2e/run.sh db-test`). They create and delete their own rows.
const base = require('./jest.config');

module.exports = {
  ...base,
  testRegex: '\\.dbtest\\.ts$',
  testTimeout: 30000,
};
