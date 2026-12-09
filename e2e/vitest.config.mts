import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
import { BaseSequencer } from 'vitest/node';

// Scenarios are numbered and share one chain and one database: run them in
// file-name order, whatever the previous run's timings were.
class ByFileName extends BaseSequencer {
  async sort(files: Parameters<BaseSequencer['sort']>[0]) {
    const name = (file: (typeof files)[number]) =>
      'moduleId' in file ? file.moduleId : (file as unknown as [unknown, string])[1];
    return [...files].sort((a, b) => name(a).localeCompare(name(b)));
  }
}

const e2eDir = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(e2eDir, '..');

// The same file docker-compose.yml feeds to the server and (mapped to
// NEXT_PUBLIC_*) to the frontend, so the harness trades on the same chain and
// Seaport contract as the product.
const serverEnv = Object.fromEntries(
  fs
    .readFileSync(path.join(repo, 'apps/server/configs/.env.example'), 'utf8')
    .split('\n')
    .filter((line) => /^[A-Z_]+=/.test(line))
    .map((line) => [
      line.slice(0, line.indexOf('=')),
      line.slice(line.indexOf('=') + 1).trim(),
    ]),
);

export default defineConfig({
  root: e2eDir,
  resolve: {
    alias: { '@': path.join(repo, 'apps/client/src') },
  },
  test: {
    environment: 'node',
    // E2E_SUITE=fault (`e2e/run.sh fault`): the fault-injection suite, which
    // stops services of the stack; its own verify stage, not part of `test`
    include: process.env.E2E_SUITE === 'fault' ? ['fault/**/*.test.ts'] : ['tests/**/*.test.ts'],
    // One chain, one database: scenarios run one after another.
    fileParallelism: false,
    sequence: { sequencer: ByFileName },
    testTimeout: 240_000,
    hookTimeout: 240_000,
    globalSetup: ['./helpers/global-setup.ts'],
    // B1 (review 4): every API answer of every scenario is checked for
    // disclosed internals (helpers/response-guard.ts)
    setupFiles: ['./helpers/response-guard.setup.ts'],
    env: {
      // What the client SDK reads at import time (see apps/client/.env.example)
      NEXT_PUBLIC_CHAIN_ID: serverEnv.CHAIN_ID,
      NEXT_PUBLIC_CHAIN_SHORT_NAME: serverEnv.CHAIN_SHORT_NAME,
      NEXT_PUBLIC_SEAPORT_ADDRESS: serverEnv.CHAIN_SEAPORT_ADDRESS.split(',')[0],
      NEXT_PUBLIC_RPC_URL: process.env.E2E_RPC_URL ?? 'http://127.0.0.1:18545',
      NEXT_PUBLIC_LOOTEX_API_BASE_URL:
        process.env.E2E_API_URL ?? 'http://localhost:12999/api',
      E2E_FRONTEND_URL: process.env.E2E_FRONTEND_URL ?? 'http://localhost:13000',
      E2E_RPC_PROXY_URL:
        process.env.E2E_RPC_PROXY_URL ?? 'http://127.0.0.1:18546',
      E2E_REPO_ROOT: repo,
    },
  },
});
