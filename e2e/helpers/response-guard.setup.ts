/**
 * Vitest setup file (e2e/vitest.config.mts `setupFiles`): runs in every test
 * worker before the scenario file is imported. Installs the response guard
 * (helpers/response-guard.ts) and fails each test whose requests got an
 * answer that discloses internals (B1, review 4).
 */
import { afterEach, expect } from 'vitest';
import {
  formatViolations,
  installResponseGuard,
  setTestNameProvider,
  takeViolations,
} from './response-guard';

installResponseGuard();
setTestNameProvider(() => {
  const state = expect.getState();
  return state.currentTestName
    ? `${(state.testPath ?? '').split('/').pop()} > ${state.currentTestName}`
    : undefined;
});

afterEach(() => {
  const violations = takeViolations();
  expect(
    violations,
    `API answers disclosed internals (e2e/helpers/response-guard.ts):\n${formatViolations(violations)}`,
  ).toEqual([]);
});
