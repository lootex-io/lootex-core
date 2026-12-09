/**
 * A Next.js dynamic route value as the value it names (review 6, X3).
 *
 * Next.js 14 hands `params` to the page still percent-encoded
 * (`/collections/soneium%3A0x…` gives `soneium%3A0x…`); other versions
 * decode. This decodes exactly once — a value that was already decoded has
 * no `%` (every pattern of sdk/api/path.ts refuses it) and is unchanged —
 * and returns undefined for an undecodable value. The result is NOT
 * trusted: it goes to an SDK endpoint, which checks it against the pattern
 * of its kind and encodes it as one path segment (sdk/api/path.ts).
 */
export const routeParam = (value: string | string[] | undefined): string | undefined => {
  if (typeof value !== 'string') return undefined;
  try {
    return decodeURIComponent(value);
  } catch {
    return undefined;
  }
};
