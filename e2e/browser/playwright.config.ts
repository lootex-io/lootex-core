/**
 * Browser flows against the running e2e stack (`e2e/run.sh up`):
 *
 *   e2e/run.sh browser            # or: pnpm test:browser
 *
 * E2E_FRONTEND_URL (default http://localhost:13000), E2E_RPC_URL, E2E_API_URL,
 * E2E_SCREENSHOT_DIR (default e2e/browser/screenshots).
 */
import fs from 'node:fs';
import path from 'node:path';
import { defineConfig } from '@playwright/test';

const browserDir = __dirname;
const repo = path.resolve(browserDir, '../..');

// What e2e/vitest.config.mts gives the harness: the client SDK reads these at
// import time, from the same file the stack's server and frontend use.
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

const env: Record<string, string> = {
  NEXT_PUBLIC_CHAIN_ID: serverEnv.CHAIN_ID,
  NEXT_PUBLIC_CHAIN_SHORT_NAME: serverEnv.CHAIN_SHORT_NAME,
  NEXT_PUBLIC_SEAPORT_ADDRESS: serverEnv.CHAIN_SEAPORT_ADDRESS.split(',')[0],
  NEXT_PUBLIC_RPC_URL: process.env.E2E_RPC_URL ?? 'http://127.0.0.1:18545',
  NEXT_PUBLIC_LOOTEX_API_BASE_URL:
    process.env.E2E_API_URL ?? 'http://localhost:12999/api',
  E2E_FRONTEND_URL: process.env.E2E_FRONTEND_URL ?? 'http://localhost:13000',
  E2E_RPC_PROXY_URL: process.env.E2E_RPC_PROXY_URL ?? 'http://127.0.0.1:18546',
  E2E_REPO_ROOT: repo,
  E2E_SCREENSHOT_DIR: path.resolve(
    process.env.E2E_SCREENSHOT_DIR ?? path.join(browserDir, 'screenshots'),
  ),
};
for (const [key, value] of Object.entries(env)) {
  process.env[key] ??= value;
}

export default defineConfig({
  testDir: browserDir,
  testMatch: '*.spec.ts',
  tsconfig: path.join(browserDir, 'tsconfig.json'),
  // One chain, one database: the flows run one after another.
  workers: 1,
  fullyParallel: false,
  retries: 0,
  timeout: 300_000,
  expect: { timeout: 60_000 },
  reporter: [['list']],
  outputDir: path.join(repo, 'node_modules/.cache/e2e-browser-results'),
  use: {
    baseURL: process.env.E2E_FRONTEND_URL,
    headless: true,
    viewport: { width: 1440, height: 1000 },
    actionTimeout: 60_000,
    navigationTimeout: 120_000,
    trace: 'off',
  },
});
