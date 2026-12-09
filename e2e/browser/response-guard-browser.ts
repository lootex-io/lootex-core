/**
 * B1 / W1 H6 (review 4): the browser flows' API answers go through the same
 * response guard as the vitest scenarios (e2e/helpers/response-guard.ts):
 * every answer the page receives from the API, of any status, is checked
 * for disclosed internals; the harness's own Node-side requests are hooked by
 * installResponseGuard (harness.ts) and collected here too. A flow with any
 * problem fails (`expectNoResponseProblems` in afterEach).
 */
import type { BrowserContext } from '@playwright/test';
import { answerProblems, formatViolations, takeViolations } from '../helpers/response-guard';

const apiBase = () => process.env.NEXT_PUBLIC_LOOTEX_API_BASE_URL as string;

const problems: string[] = [];

/** Inspects every API answer of the pages of `context`. */
export const guardResponses = (context: BrowserContext) => {
  context.on('response', async (response) => {
    if (!response.url().startsWith(apiBase())) return;
    let text: string;
    try {
      text = await response.text();
    } catch {
      return; // no body (redirect, aborted, closed page)
    }
    const url = response.url().replace(/([?&](signature|message)=)[^&]*/gi, '$1…');
    for (const problem of answerProblems(text, response.headers()['content-type'] ?? '')) {
      problems.push(`${response.request().method()} ${url} -> ${response.status()}: ${problem}`);
    }
  });
};

/** Throws with every problem seen since the last call (page and harness). */
export const expectNoResponseProblems = () => {
  const found = problems.splice(0, problems.length);
  const harness = takeViolations();
  if (harness.length > 0) found.push(formatViolations(harness));
  if (found.length > 0) {
    throw new Error(`API answers disclosed internals:\n${found.join('\n')}`);
  }
};
