/* the dbtest config, with this folder added to the roots (W3 red runs only) */
const path = require('path');
const base = require('/Users/dtsneg/orca/workspaces/lootex-core/conch/apps/server/jest.db.config.js');
module.exports = { ...base, rootDir: '/Users/dtsneg/orca/workspaces/lootex-core/conch/apps/server/src', roots: ['/Users/dtsneg/orca/workspaces/lootex-core/conch/apps/server/src', __dirname] };
