import { ThirdPartyAttribute } from '@/api/v3/trait/trait.interface';

/**
 * Review 4, U6: bounds on what one imported token's metadata may write.
 * A token URI is chosen by whoever deployed the contract; any anonymous
 * request for a missing asset of an importable contract imports it
 * (decision 16). Before this, `attributes` with 250k entries became 250k
 * `asset_traits` rows in one bulk insert, and every string went to a
 * `varchar` without a length. The 500-row bound of the dev read-only guard
 * (common/read-only/refresh-scopes.ts, ASSET_IMPORT) was only a declaration.
 *
 * Orchestrator defaults (not yet confirmed by the product owner): longer
 * text is cut, an over-long URL is dropped (a cut URL is a wrong URL),
 * attributes after the first MAX_TRAITS are dropped.
 */
export const METADATA_LIMITS = {
  /** attributes (asset_traits rows) per asset */
  traits: 200,
  /** trait_type / display_type / value */
  traitText: 256,
  name: 256,
  description: 10_000,
  /** an http(s) / ipfs / ar URL */
  url: 2_048,
  /** a `data:` URI (on-chain art: image, image_data, token URI) */
  dataUri: 256 * 1024,
  backgroundColor: 32,
} as const;

const asText = (value: unknown): string | undefined => {
  if (value === null || value === undefined) return undefined;
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return String(value);
  }
  return undefined; // objects / arrays are not text
};

/** text cut to `max` characters; undefined when not text */
export const capText = (value: unknown, max: number): string | undefined => {
  const text = asText(value);
  return text === undefined ? undefined : text.slice(0, max);
};

/** a trimmed URL, or undefined when it is not text or over its bound */
export const capUrl = (value: unknown): string | undefined => {
  const text = asText(value)?.trim();
  if (!text) return undefined;
  const max = /^data:/i.test(text) ? METADATA_LIMITS.dataUri : METADATA_LIMITS.url;
  return text.length > max ? undefined : text;
};

/** the traits of one asset, bounded in number and in each field's length */
export const capTraits = (traits: ThirdPartyAttribute[]): ThirdPartyAttribute[] =>
  traits.slice(0, METADATA_LIMITS.traits).map((trait) => ({
    ...trait,
    trait_type: capText(trait?.trait_type, METADATA_LIMITS.traitText) ?? '',
    display_type: capText(trait?.display_type, METADATA_LIMITS.traitText) ?? '',
    value: (capText(trait?.value, METADATA_LIMITS.traitText) ?? '') as any,
  }));

/** The asset columns taken from token metadata, each bounded. */
export const boundedAssetMetadata = (
  metadata: Record<string, unknown> | undefined | null,
  tokenUri: unknown,
) => {
  const m = metadata ?? {};
  const imageData = asText(m.image_data);
  return {
    name: capText(m.name, METADATA_LIMITS.name) || undefined,
    description: capText(m.description, METADATA_LIMITS.description),
    imageUrl: capUrl(m.image) || capUrl(m.image_url),
    imageData:
      imageData && imageData.length <= METADATA_LIMITS.dataUri ? imageData : null,
    externalUrl: capUrl(m.external_url),
    backgroundColor: capText(m.background_color, METADATA_LIMITS.backgroundColor),
    animationUrl: capUrl(m.animation_url),
    tokenUri: capUrl(tokenUri) ?? '',
  };
};
