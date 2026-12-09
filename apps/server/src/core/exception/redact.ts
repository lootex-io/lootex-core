/**
 * What an error may say in a response, and how it is written to the log
 * (third review T2 / B2).
 *
 * Upstream error text — an ethers error that names the RPC endpoint (provider
 * keys live in the URL path), a Sequelize error with its SQL, a stack trace
 * with file paths — never goes to a client. The log keeps the detail, with
 * every URL cut down to scheme://host[:port].
 */
import { STATUS_CODES } from 'node:http';


/**
 * scheme://[userinfo@]host[:port][/path][?query][#fragment] →
 * scheme://host[:port]: the one implementation lives in the log redactor
 * (core/log/redact.ts, review 4 U21), which every log line goes through.
 */
export { urlsToHost } from '@/core/log/redact';
import { mapUrls } from '@/core/log/redact';

/**
 * Text that comes from a library, a node or the database rather than from a
 * message we wrote: SQL, Postgres error phrases, stack frames, file paths,
 * ethers' `key=value` error dump.
 */
const UPSTREAM_PATTERNS: readonly RegExp[] = [
  // SQL statements (upper-case keywords, as Sequelize writes them)
  /\b(SELECT|INSERT\s+INTO|UPDATE|DELETE\s+FROM|ORDER\s+BY|WHERE|RETURNING)\b[\s\S]*\b(FROM|SET|VALUES|WHERE|LIMIT|AND|OR|ASC|DESC)\b/,
  // Postgres / Sequelize error phrases
  /syntax error at or near|relation "|column "|violates [a-z ]*constraint|duplicate key value|invalid input syntax for|operator does not exist|Sequelize[A-Z]\w*Error|\bSQLSTATE\b/i,
  // stack frames and source locations
  /\n\s*at\s|\bat\s+\S+\s+\(|\bat\s+(async\s+)?\/|\.(ts|js|mjs|cjs):\d+/,
  // file system paths of the deployment
  /\/app\/|node_modules|\/usr\/(src|lib)\/|\/home\//,
  // ethers v5 error dump (`… (reason="…", code=SERVER_ERROR, version=…)`)
  /\b(requestBody|serverError|requestMethod)=|\bcode=[A-Z_]+|\bversion=[a-z-]+\/\d/,
  // JavaScript runtime errors (a TypeError of ours is not a message for the client)
  /Cannot (read|set) propert|Cannot destructure|is not a function|is not defined|is not iterable|Maximum call stack|of (undefined|null)\b/,
  // network errors of Node / axios naming hosts and ports
  /\b(ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH)\b/,
];

/**
 * Longer than this, a message is a dump, not a message we wrote. Our longest
 * is the order-shape "fee-changed:" refusal with three 78-digit wei amounts
 * (~450 characters); the client needs it verbatim (W5-H5).
 */
const MAX_PUBLIC_MESSAGE_LENGTH = 600;

/** The standard reason phrase of a status ("Bad Request"). */
export const genericMessage = (status: number): string =>
  STATUS_CODES[status] ?? 'Error';

/**
 * Longest text {@link looksUpstream} runs its patterns on. The first pattern
 * (`SELECT … FROM`) backtracks quadratically; review 5 (V2 class) bounds the
 * input instead: a longer text is a dump anyway (counts as upstream).
 */
const MAX_UPSTREAM_SCAN_LENGTH = 4096;

/** True when the text carries anything of {@link UPSTREAM_PATTERNS} (or is too long to be ours). */
export const looksUpstream = (text: string): boolean =>
  text.length > MAX_UPSTREAM_SCAN_LENGTH ||
  UPSTREAM_PATTERNS.some((pattern) => pattern.test(text));

/**
 * A message of an HttpException we raised, as the client may see it: kept,
 * unless it carries upstream text (then the status's reason phrase); any URL
 * left in it is replaced by `<url>`.
 */
export const publicMessage = (text: string, status: number): string => {
  if (text.length > MAX_PUBLIC_MESSAGE_LENGTH || looksUpstream(text)) {
    return genericMessage(status);
  }
  // linear URL scan (review 5, V2 class), not a backtracking pattern
  return mapUrls(text, () => '<url>');
};
