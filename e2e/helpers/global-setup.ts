/**
 * Runs once before the scenarios: makes sure the stack is the e2e stack (an
 * anvil fork, not a real chain) and that the NFT poller has imported the
 * whitelisted token range the scenarios trade.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
// type only: response-guard.ts imports vitest, which globalSetup must not
import type { ResponseViolation } from './response-guard';

const rpcUrl = process.env.E2E_RPC_URL ?? 'http://127.0.0.1:18545';
const apiUrl = process.env.E2E_API_URL ?? 'http://localhost:12999/api';

const rpc = async (method: string) => {
  const response = await fetch(rpcUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: [] }),
  });
  return (await response.json()) as { result?: string; error?: unknown };
};

export default async function setup() {
  // B1 (review 4): the response guard of every worker appends what it finds
  // here; the teardown below fails the run when anything was found (also a
  // request of a beforeAll / afterAll, which no test's afterEach sees).
  const guardFile = path.join(
    fs.mkdtempSync(path.join(os.tmpdir(), 'lootex-e2e-guard-')),
    'violations.jsonl',
  );
  fs.writeFileSync(guardFile, '');
  process.env.E2E_RESPONSE_GUARD_FILE = guardFile;

  const node = await rpc('anvil_nodeInfo').catch(() => undefined);
  if (!node?.result) {
    throw new Error(
      `${rpcUrl} is not an anvil node. Start the e2e stack with \`e2e/run.sh up\`; the tests move funds and must never run against a real chain.`,
    );
  }

  const deadline = Date.now() + 180_000;
  for (;;) {
    const response = await fetch(
      `${apiUrl}/v3/assets/soneium/0xfc8e7bda94874f6baa591dd70af0fda1fca201ab/39`,
    ).catch(() => undefined);
    if (response?.ok) break;
    if (Date.now() > deadline) {
      throw new Error(
        'The API does not know token 39 of the whitelisted collection: the NFT poller did not finish its range sync',
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }

  return () => {
    const lines = fs.readFileSync(guardFile, 'utf8').split('\n').filter(Boolean);
    fs.rmSync(path.dirname(guardFile), { recursive: true, force: true });
    if (lines.length > 0) {
      const violations = lines.map((line) => JSON.parse(line) as ResponseViolation);
      throw new Error(
        `${violations.length} API answer(s) disclosed internals (e2e/helpers/response-guard.ts):\n${violations
          .map((v) => `${v.test ?? '(outside a test)'}: ${v.method} ${v.url} -> ${v.status}: ${v.problem}`)
          .join('\n')}`,
      );
    }
  };
}
