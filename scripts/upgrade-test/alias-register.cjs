// Preloaded by scripts/upgrade-test.sh when it runs the tsc output of the
// server: resolves the `@/...` path alias of apps/server/tsconfig.json
// (baseUrl src, "@/*" -> "*", and bare imports relative to the baseUrl)
// against UPGRADE_DIST, as `nest build` does at build time. Nothing else.
const Module = require('module');
const path = require('path');

const dist = process.env.UPGRADE_DIST;
if (!dist) throw new Error('alias-register: UPGRADE_DIST is not set');

const resolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
  if (request.startsWith('@/')) {
    return resolve.call(this, path.join(dist, request.slice(2)), ...rest);
  }
  try {
    return resolve.call(this, request, ...rest);
  } catch (error) {
    // baseUrl `src`: a bare `core/...` import is relative to it
    if (error.code !== 'MODULE_NOT_FOUND' || request.startsWith('.')) throw error;
    return resolve.call(this, path.join(dist, request), ...rest);
  }
};
