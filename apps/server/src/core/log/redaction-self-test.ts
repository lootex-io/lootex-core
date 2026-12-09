/**
 * Boot self-test of log redaction (review 6, X1 / X10 class): every server
 * process (main.ts, event-poller.ts, event-poller-nft-transfer.ts) runs it
 * before it builds its Nest app.
 *
 * For each configured secret (configuration/log-secrets.ts: the values of
 * the secret-named variables, and the key-like parts of their URLs) it
 * builds canaries — `prefix<secret>suffix`, the secret as a field value, in
 * a URL's user info (raw and URL-encoded), in a JSON text
 * `{"password":"<secret>"}`, in an Error's message — and sends them through
 * the REAL logger path: a pino logger built by pino-http from
 * loggerParams() (the logMethod hook and the redacting sink every process
 * uses), and the console path (redactForLog, redactedErrorText). A canary
 * whose secret (as it is, JSON-escaped or URL-encoded) is found in the
 * output "survived"; so did a secret that is not a URL and is not replaced
 * whole in plain text.
 *
 * Production refuses to start (non-zero exit through the entry point's
 * bootstrap catch) when the secret source can not be loaded, a canary
 * survives, or a secret is too short to be redacted. Any other mode warns
 * loudly and starts. Messages name the VARIABLE, never its value.
 */
import { randomBytes } from 'crypto';
import { Logger } from '@nestjs/common';
import pinoHttp from 'pino-http';
import { env } from '@/configuration/env';
import { loadSecretList, processEnvironment } from '@/configuration/log-secrets';
import { REDACTED, loadSecretSourceNow, redactForLog, redactText } from '@/core/log/redact';
import { loggerParams } from '@/core/log/pino-options';
import { redactedErrorText } from '@/core/log/process-logging';

export type RedactionSelfTestResult = {
  /** the secret source threw (the error's name, not its text) */
  loadFailed?: string;
  /** variables with a secret that survived a canary */
  survived: string[];
  /** variables whose value could not be parsed (listed raw) */
  unparsable: string[];
  /** variables with a value too short to be redacted */
  tooShort: string[];
  /**
   * review 8, Z2: secret-named variables with a value for which no secret is
   * listed (nothing would redact it, no canary tests it)
   */
  uncovered: string[];
};

const forms = (v: string): string[] => {
  const out = new Set([v, JSON.stringify(v).slice(1, -1), v.replace(/["\\]/g, '\\$&')]);
  try {
    out.add(encodeURIComponent(v));
  } catch {
    // a lone surrogate has no URL encoding
  }
  return [...out];
};

const encoded = (v: string): string => {
  try {
    return encodeURIComponent(v);
  } catch {
    return v;
  }
};

/** the canary texts of one secret */
export const canariesOf = (v: string): string[] => [
  `canary-prefix${v}canary-suffix`,
  `https://canary-user:${v}@canary.invalid/path`,
  `https://canary-user:${encoded(v)}@canary.invalid/path`,
  JSON.stringify({ password: v }),
];

/** what every log path writes for the canaries of `v` */
const outputsFor = (v: string): string[] => {
  const lines: string[] = [];
  const params = loggerParams({ production: true, sink: { write: (line: string) => lines.push(String(line)) } });
  const logger = (pinoHttp as unknown as (...a: unknown[]) => { logger: Record<string, (...a: unknown[]) => void> })(
    ...(params.pinoHttp as unknown[]),
  ).logger;
  const out: string[] = [];
  for (const canary of canariesOf(v)) {
    logger.info.call(logger, canary);
    logger.info.call(logger, { detail: canary }, 'canary field');
    logger.error.call(logger, new Error(canary));
    out.push(JSON.stringify(redactForLog({ detail: canary, message: canary })));
    out.push(redactedErrorText(new Error(canary)));
  }
  return [...out, ...lines];
};

/**
 * A secret that is not a URL must be replaced WHOLE: `prefix <v> suffix`
 * becomes exactly `prefix <redacted> suffix` (a secret redacted only in
 * pieces — the old comma split — leaves part of itself; a URL is reduced by
 * the URL step instead and is checked by {@link outputsFor} only).
 */
const partlyKept = (v: string): boolean => !v.includes('://') && !replacedWhole(v);

/**
 * `v` between padding is replaced by exactly one REDACTED with nothing of it
 * left. Review 8, Z2: the padding is six spaces a side, and only padding may
 * be taken with it: the redactor widens a match that ends inside a JSON escape
 * (a secret ending in `\` takes the next character, X10), which is
 * over-redaction, not a leak; a secret (trimmed, so its own edges are not
 * spaces) redacted in pieces still leaves a character and fails.
 */
export const replacedWhole = (v: string): boolean => {
  const pad = ' '.repeat(6);
  const out = redactText(`canary-prefix${pad}${v}${pad}canary-suffix`);
  const at = out.indexOf(REDACTED);
  return (
    at >= 0 &&
    out.startsWith('canary-prefix') &&
    out.endsWith('canary-suffix') &&
    out.indexOf(REDACTED, at + 1) < 0 &&
    /^ *$/.test(out.slice('canary-prefix'.length, at)) &&
    /^ *$/.test(out.slice(at + REDACTED.length, out.length - 'canary-suffix'.length))
  );
};

/**
 * Review 7 (open item of review 6): LOG_REDACTION_PROVE_BREAK, for
 * scripts/prod-profile-check.sh only. When it is set (any value), the
 * self-test also checks one PLANTED secret: a fresh random value under this
 * name, which is in no secret list, so the redactor can not know it - the
 * situation of a secret variable missing from the list (the X1 failure).
 * Its canaries go through the same log paths and the same detection as
 * every configured secret; it survives, and a production process refuses to
 * start, naming this variable. The switch can only make a process refuse to
 * start - it never changes what is redacted - and the CI workflow refuses
 * any `*_PROVE_BREAK` variable (scripts/verify.sh ci-workflow).
 */
export const PROVE_BREAK_ENV = 'LOG_REDACTION_PROVE_BREAK';

/** the planted secret of {@link PROVE_BREAK_ENV}: random, never configured anywhere */
const plantedSecret = (): string => `plantedCanary${randomBytes(16).toString('hex')}`;

/** Runs the canaries for every configured secret of `source` (default: this process's environment). */
export const runRedactionSelfTest = (
  source: Record<string, string | undefined> = processEnvironment(),
): RedactionSelfTestResult => {
  const loaded = loadSecretSourceNow();
  let list: ReturnType<typeof loadSecretList>;
  try {
    list = loadSecretList(source);
  } catch (error) {
    return { loadFailed: (error as Error)?.name ?? 'error', survived: [], unparsable: [], tooShort: [], uncovered: [] };
  }
  const checked: [string, string[]][] = [...list.byName];
  if (source[PROVE_BREAK_ENV]) {
    checked.push([PROVE_BREAK_ENV, [plantedSecret()]]);
  }
  const survived: string[] = [];
  for (const [name, secrets] of checked) {
    if (secrets.some((v) => outputsFor(v).some((text) => forms(v).some((f) => text.includes(f))) || partlyKept(v))) {
      survived.push(name);
    }
  }
  return {
    ...('failed' in loaded ? { loadFailed: loaded.failed } : {}),
    survived,
    unparsable: list.problems,
    tooShort: list.tooShort,
    uncovered: list.uncovered,
  };
};

/** the problems of a result, as sentences that name variables only */
export const selfTestProblems = (result: RedactionSelfTestResult): string[] => [
  ...(result.loadFailed ? [`the secret list could not be loaded (${result.loadFailed})`] : []),
  ...(result.survived.length
    ? [`a canary built from the value of ${result.survived.join(', ')} survived log redaction`]
    : []),
  ...(result.uncovered.length
    ? [`no secret is listed for the value of ${result.uncovered.join(', ')}: it would not be redacted nor canary-tested`]
    : []),
  ...(result.tooShort.length
    ? [
        `${result.tooShort.join(', ')} ${result.tooShort.length > 1 ? 'are' : 'is'} shorter than 8 characters ` +
          `and can not be redacted from logs (use a longer value)`,
      ]
    : []),
];

/**
 * Called by every process entry point before the Nest app is built: throws
 * (the entry point exits non-zero) in production when a problem is found,
 * warns loudly otherwise.
 */
export const enforceRedactionSelfTest = (
  processName: string,
  options: {
    nodeEnv?: string;
    source?: Record<string, string | undefined>;
    warn?: (message: string) => void;
  } = {},
): RedactionSelfTestResult => {
  const nodeEnv = options.nodeEnv ?? env.nodeEnv();
  const result = runRedactionSelfTest(options.source);
  const problems = selfTestProblems(result);
  const unparsable = result.unparsable.length
    ? [`${result.unparsable.join(', ')} could not be parsed; redacted as a whole value only`]
    : [];
  if (problems.length > 0 && nodeEnv === 'production') {
    throw new Error(`${processName}: refusing to start in production: log redaction self-test failed: ${problems.join('; ')}.`);
  }
  const all = [...problems, ...unparsable];
  if (all.length > 0) {
    const warn = options.warn ?? ((message: string) => new Logger('LogRedaction').warn(message));
    const bar = '!'.repeat(78);
    warn(
      `\n${bar}\n!! LOG REDACTION SELF-TEST (${processName}): ${all.join('; ')}.\n` +
        `!! With NODE_ENV=production this process refuses to start.\n${bar}\n`,
    );
  }
  return result;
};
