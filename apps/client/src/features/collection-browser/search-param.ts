import type { SearchParams } from './search';

const isString = (value: unknown): value is string => typeof value === 'string';

/**
 * The `?search=` URL parameter as `SearchParams` (review 4, W6 H2): only the
 * known keys, each of the type it must have. The state is spread into the
 * `GET explore/assets` query, which now refuses undeclared keys (400): an
 * old or hand-edited link with anything else must not empty the grid.
 * Unreadable JSON is no search.
 */
/**
 * Filters a page can own (review 6, X5): on a collection page the collection
 * is the page's, not URL state — `?search={"collection":…}` must not show
 * another collection's NFTs under this one's header, badge and floor. The
 * chain and the wallet of an account page are never search keys at all.
 */
export const PAGE_OWNED_FILTERS = ['collection'] as const;
export type PageOwnedFilter = (typeof PAGE_OWNED_FILTERS)[number];

export const parseSearchParam = (
  text: string | null,
  { pageOwns = [] }: { pageOwns?: readonly PageOwnedFilter[] } = {},
): SearchParams => {
  if (!text) return {};
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return {};
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const input = raw as Record<string, unknown>;
  const search: SearchParams = {};
  for (const key of ['keywords', 'priceSymbol', 'priceMin', 'priceMax', 'sortBy'] as const) {
    if (isString(input[key])) search[key] = input[key];
  }
  if (Array.isArray(input.orderStatus)) {
    search.orderStatus = input.orderStatus.filter(isString);
  }
  if (Array.isArray(input.traits)) {
    search.traits = input.traits
      .filter(
        (trait): trait is { traitType: string; value: string } =>
          !!trait &&
          typeof trait === 'object' &&
          isString((trait as { traitType?: unknown }).traitType) &&
          isString((trait as { value?: unknown }).value),
      )
      .map(({ traitType, value }) => ({ traitType, value }));
  }
  const collection = input.collection as { slug?: unknown; name?: unknown } | undefined;
  if (
    !pageOwns.includes('collection') &&
    collection &&
    typeof collection === 'object' &&
    isString(collection.slug)
  ) {
    search.collection = {
      slug: collection.slug,
      ...(isString(collection.name) ? { name: collection.name } : {}),
    };
  }
  return search;
};
