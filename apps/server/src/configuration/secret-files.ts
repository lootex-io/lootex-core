import { randomBytes } from 'crypto';
import { readFileSync } from 'fs';
import { isPlaceholderSecret } from '@/configuration/auth-secrets';

/** The secrets that may come from a file (`<NAME>_FILE`). */
export const FILE_SECRETS = ['JWT_SECRET', 'AUTH_COOKIE_SECRET'] as const;

export type SecretSource = 'env' | 'file' | 'ephemeral' | 'unset';

/**
 * Fills JWT_SECRET / AUTH_COOKIE_SECRET of `config` (the merged env file +
 * process environment) in place and returns where each came from:
 *
 *  - `<NAME>` set to a real value: used as it is (`env`).
 *  - `<NAME>_FILE` set and `<NAME>` unset (any mode), or `<NAME>` a known
 *    placeholder outside production: the trimmed file content (`file`). The
 *    development compose stack generates these files on first start into a
 *    named volume (service `dev-secrets`), so a dev stack never runs on a
 *    value the whole world knows. A missing or empty file throws.
 *  - neither, outside production: a random value for this process only
 *    (`ephemeral`; sessions end when the API restarts). `pnpm dev` on the
 *    host works without configuring a secret.
 *  - neither, in production: left unset, and enforceAuthSecrets refuses to
 *    boot (`unset`). A production placeholder is never replaced either.
 */
export const resolveSecretFiles = (
  config: Record<string, unknown>,
  read: (path: string) => string = (path) => readFileSync(path, 'utf-8'),
  random: () => string = () => randomBytes(32).toString('hex'),
): Record<string, SecretSource> => {
  const production = config.NODE_ENV === 'production';
  const sources: Record<string, SecretSource> = {};
  for (const name of FILE_SECRETS) {
    const value = typeof config[name] === 'string' ? (config[name] as string) : '';
    const file =
      typeof config[`${name}_FILE`] === 'string'
        ? (config[`${name}_FILE`] as string).trim()
        : '';
    const replaceable = !value || (!production && isPlaceholderSecret(value));
    if (value && !replaceable) {
      sources[name] = 'env';
    } else if (file) {
      let content: string;
      try {
        content = read(file).trim();
      } catch (e) {
        throw new Error(`${name}_FILE=${file} cannot be read: ${e?.message}`);
      }
      if (!content) throw new Error(`${name}_FILE=${file} is empty`);
      config[name] = content;
      sources[name] = 'file';
    } else if (!production && !value) {
      config[name] = random();
      sources[name] = 'ephemeral';
    } else {
      sources[name] = value ? 'env' : 'unset';
    }
  }
  return sources;
};

/**
 * Optional secrets that may come from a file: never generated, never
 * required here (the feature is off without them). SSR_FORWARD_SECRET is
 * shared by the API and the frontend server (decision of 2026-12-08: the
 * server-side rendering forwards the visitor's address to the rate limiter).
 */
export const OPTIONAL_FILE_SECRETS = ['SSR_FORWARD_SECRET'] as const;

/**
 * `<NAME>` set: used as it is; else `<NAME>_FILE` set: its trimmed content (a
 * missing or empty file throws, as for the auth secrets); else left unset.
 */
export const resolveOptionalSecretFiles = (
  config: Record<string, unknown>,
  read: (path: string) => string = (path) => readFileSync(path, 'utf-8'),
): Record<string, SecretSource> => {
  const sources: Record<string, SecretSource> = {};
  for (const name of OPTIONAL_FILE_SECRETS) {
    const value = typeof config[name] === 'string' ? (config[name] as string) : '';
    const file =
      typeof config[`${name}_FILE`] === 'string'
        ? (config[`${name}_FILE`] as string).trim()
        : '';
    if (value) {
      sources[name] = 'env';
    } else if (file) {
      let content: string;
      try {
        content = read(file).trim();
      } catch (e) {
        throw new Error(`${name}_FILE=${file} cannot be read: ${e?.message}`);
      }
      if (!content) throw new Error(`${name}_FILE=${file} is empty`);
      config[name] = content;
      sources[name] = 'file';
    } else {
      sources[name] = 'unset';
    }
  }
  return sources;
};
