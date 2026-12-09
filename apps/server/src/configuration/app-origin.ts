import { env } from '@/configuration/env';

/**
 * The origin of a URL ("https://app.example.com", no path, no trailing
 * slash, lower case), or null when the value is not an absolute http(s) URL.
 */
export const toOrigin = (value: string | undefined | null): string | null => {
  if (!value) return null;
  try {
    const url = new URL(value.trim());
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return url.origin.toLowerCase();
  } catch {
    return null;
  }
};

export type AppOrigin = {
  /** scheme://host[:port] of the frontend */
  origin: string;
  /** host[:port]: the EIP-4361 `domain` of the sign-in message */
  host: string;
};

/** The frontend's origin, from APP_URL. Throws when APP_URL is not a URL. */
export const parseAppOrigin = (appUrl: string): AppOrigin => {
  const origin = toOrigin(appUrl);
  if (!origin) {
    throw new Error(
      `APP_URL must be an absolute http(s) URL, got "${appUrl}" (see configs/.env.example)`,
    );
  }
  return { origin, host: new URL(origin).host };
};

/**
 * The CORS / Origin allow-list: CORS_ORIGINS (comma-separated) or, when it is
 * empty, the origin of APP_URL. Entries that are not origins ("*", paths,
 * garbage) throw: a typo must not silently open or close the API.
 */
export const parseAllowedOrigins = (
  corsOrigins: string,
  appUrl: string,
): ReadonlySet<string> => {
  const entries = corsOrigins
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (entries.length === 0) {
    return new Set([parseAppOrigin(appUrl).origin]);
  }
  return new Set(
    entries.map((entry) => {
      const origin = toOrigin(entry);
      if (!origin || origin !== entry.toLowerCase().replace(/\/$/, '')) {
        throw new Error(
          `CORS_ORIGINS entry "${entry}" is not an origin (scheme://host[:port])`,
        );
      }
      return origin;
    }),
  );
};

/** The configured app origin (APP_URL), read once per call. */
export const appOrigin = (): AppOrigin => parseAppOrigin(env.appUrl());

/** The configured allow-list (CORS_ORIGINS, default APP_URL's origin). */
export const allowedOrigins = (): ReadonlySet<string> =>
  parseAllowedOrigins(env.corsOrigins(), env.appUrl());
