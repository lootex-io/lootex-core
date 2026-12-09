/**
 * THE path builder of the API client (review 6, X3).
 *
 * A value that names a resource in an API path — a collection slug, a chain
 * short name, a contract address, a token id, a chain id, a transaction
 * hash — very often comes from a URL the visitor typed (Next.js route
 * params, decoded: `/collections/..%2Forders%2Fplatform-fee` arrives as the
 * slug `../orders/platform-fee`). Interpolated into `/v3/collections/${slug}`
 * it made the SSR server request ANOTHER API route (`/v3/orders/platform-fee`)
 * carrying the SSR forward secret.
 *
 * So no value is ever path text: `apiPath` takes fixed words (string
 * literals, checked to be plain words) and `segment.<kind>(value)` parts;
 * each value is checked against the pattern of its kind (throws
 * `InvalidPathSegmentError` before any request) and then encoded with
 * `encodeURIComponent` as exactly ONE segment. The patterns admit no dot
 * segment, `/`, `?`, `#`, `%` or `\`, so neither a plain nor an encoded nor a
 * double-encoded traversal can survive, and the encoding is a second wall.
 *
 * Guards: `src/sdk/api/path.test.ts` drives every dynamic endpoint with the
 * traversal payloads; `src/architecture.test.ts` refuses, in
 * `sdk/api/endpoints/**`, a `path:` that is not `apiPath(...)` and any
 * template literal with an interpolation or `+` on strings; `createRequest`
 * refuses at run time a path with a dot segment, an encoded dot or slash, a
 * query or fragment (callers outside the SDK, e.g. the e2e harness).
 */

export class InvalidPathSegmentError extends Error {
  constructor(kind: string, value: unknown) {
    // the value is not echoed whole: it is visitor input
    super(
      `Invalid ${kind} in an API path: ${JSON.stringify(String(value).slice(0, 80))}`,
    );
    this.name = 'InvalidPathSegmentError';
  }
}

declare const segmentBrand: unique symbol;

/** One checked, encoded path segment (only `segment.*` makes one). */
export type PathSegment = {
  readonly [segmentBrand]: true;
  readonly encoded: string;
};

declare const pathBrand: unique symbol;
/** A path built by `apiPath` */
export type ApiPath = string & { readonly [pathBrand]: true };

const SEGMENT = Symbol('lootex.api-path-segment');

/**
 * The patterns, by kind. A collection slug is what the server stores
 * (`<chain short name>:<contract address>` for imported collections, or a
 * word with dashes): letters / digits first, then letters, digits, `-`,
 * `_`, `.`, `:`, `~`; at most 200 characters (the server's QUERY_TEXT_MAX).
 */
export const SEGMENT_PATTERNS = {
  slug: /^[\p{L}\p{N}][\p{L}\p{N}_.:~-]{0,199}$/u,
  chainShortName: /^[a-z0-9][a-z0-9-]{0,31}$/,
  address: /^0x[0-9a-fA-F]{40}$/,
  /** a uint256 in canonical decimal (no sign, no leading zero) */
  tokenId: /^(0|[1-9][0-9]{0,77})$/,
  chainId: /^[1-9][0-9]{0,9}$/,
  txHash: /^0x[0-9a-fA-F]{64}$/,
} as const;

export type SegmentKind = keyof typeof SEGMENT_PATTERNS;

const make =
  (kind: SegmentKind) =>
  (value: string | number | bigint): PathSegment => {
    const text =
      typeof value === 'string' ||
      typeof value === 'bigint' ||
      (typeof value === 'number' && Number.isSafeInteger(value))
        ? `${value}`
        : undefined;
    if (text === undefined || !SEGMENT_PATTERNS[kind].test(text)) {
      throw new InvalidPathSegmentError(kind, value);
    }
    return { [SEGMENT]: true, encoded: encodeURIComponent(text) } as unknown as PathSegment;
  };

export const segment = {
  slug: make('slug'),
  chainShortName: make('chainShortName'),
  address: make('address'),
  tokenId: make('tokenId'),
  chainId: make('chainId'),
  txHash: make('txHash'),
} as const satisfies Record<SegmentKind, (value: string | number | bigint) => PathSegment>;

/** a fixed word of a path: `v3`, `collections`, `by-collection-slugs`, `syncCollection` */
const WORD = /^[A-Za-z][A-Za-z0-9-]*$/;

const isSegment = (part: unknown): part is PathSegment =>
  typeof part === 'object' && part !== null && (part as Record<symbol, unknown>)[SEGMENT] === true;

/**
 * `/<part>/<part>…`: each part a fixed word or a `segment.*` value.
 * Throws InvalidPathSegmentError for anything else.
 */
export const apiPath = (...parts: (string | PathSegment)[]): ApiPath => {
  if (parts.length === 0) throw new InvalidPathSegmentError('path', '');
  return `/${parts
    .map((part) => {
      if (isSegment(part)) return part.encoded;
      if (typeof part === 'string' && WORD.test(part)) return part;
      throw new InvalidPathSegmentError('path word', part);
    })
    .join('/')}` as ApiPath;
};

/**
 * The resource reference of one asset. A string `chain/contract/tokenId`
 * (what older callers and the e2e harness pass) is split and each part is
 * checked like the object form; anything else is refused.
 */
export type AssetRef = {
  chainShortName: string;
  contractAddress: string;
  tokenId: string | number | bigint;
};
export type ContractRef = { chainShortName: string; contractAddress: string };

const splitRef = (ref: string, parts: number, kind: string): string[] => {
  const split = typeof ref === 'string' ? ref.split('/') : [];
  if (split.length !== parts) throw new InvalidPathSegmentError(kind, ref);
  return split;
};

export const assetSegments = (ref: AssetRef | string): PathSegment[] => {
  const { chainShortName, contractAddress, tokenId } =
    typeof ref === 'string'
      ? (([c, a, t]) => ({ chainShortName: c, contractAddress: a, tokenId: t }))(
          splitRef(ref, 3, 'asset id'),
        )
      : ref;
  return [
    segment.chainShortName(chainShortName),
    segment.address(contractAddress),
    segment.tokenId(tokenId),
  ];
};

export const contractSegments = (ref: ContractRef | string): PathSegment[] => {
  const { chainShortName, contractAddress } =
    typeof ref === 'string'
      ? (([c, a]) => ({ chainShortName: c, contractAddress: a }))(
          splitRef(ref, 2, 'contract id'),
        )
      : ref;
  return [segment.chainShortName(chainShortName), segment.address(contractAddress)];
};

/**
 * Run-time backstop of `createRequest` for paths it did not build itself
 * (the `request` the API client exposes): one leading `/`, then segments of
 * unreserved / sub-delim characters or `%XX` escapes — but no empty, `.`
 * or `..` segment, no escaped `.`, `/` or `\` (`%2e`, `%2f`, `%5c`), no `?`,
 * `#` or `\`. Returns the reason, or undefined when the path is acceptable.
 */
export const unsafePathReason = (path: string): string | undefined => {
  if (typeof path !== 'string' || !path.startsWith('/')) return 'not an absolute path';
  if (/[?#\\\s]/.test(path)) return 'query, fragment, backslash or space in the path';
  if (/%(2e|2f|5c|25|00)/i.test(path)) return 'an escaped dot, slash, backslash, percent or NUL';
  const segments = path.slice(1).split('/');
  if (segments.some((s) => s === '' || s === '.' || s === '..')) return 'an empty or dot segment';
  if (!/^(\/([A-Za-z0-9\-._~!$&'()*+,;=:@]|%[0-9A-Fa-f]{2})+)+$/.test(path)) {
    return 'a character that is not allowed in a path';
  }
  return undefined;
};
