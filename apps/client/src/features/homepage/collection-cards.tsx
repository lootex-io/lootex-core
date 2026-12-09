import { getImageUrl } from '@/lib/image';
import type { LootexCollection } from '@/sdk/exports/collection';
import { safeImageUrl } from '@/utils/safe-url';
import Link from 'next/link';

type FeaturedAsset = { id: string; name?: string; imageUrl?: string };
export type HomepageCollection = LootexCollection & {
  featured?: FeaturedAsset[];
};

/**
 * Every collection the marketplace indexes, whether or not it has traded yet.
 */
export function CollectionCards({
  collections,
}: {
  collections: HomepageCollection[];
}) {
  if (collections.length === 0) {
    return (
      <p className="text-muted-foreground bg-white rounded-lg p-4">
        No collections yet. Collections listed in the server&apos;s
        NFT_POLLER_WHITELIST setting appear here once the NFT poller has
        imported their first tokens.
      </p>
    );
  }

  return (
    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3 md:gap-4">
      {collections.map((collection) => {
        const images = [
          collection.featuredImageUrl,
          collection.bannerImageUrl,
          collection.logoImageUrl,
          ...(collection.featured ?? []).map((asset) => asset.imageUrl),
        ].filter((url): url is string => !!url);
        const cover = images.slice(0, 4);

        return (
          <Link
            key={collection.id}
            href={`/collections/${collection.slug}`}
            className="flex flex-col bg-white rounded-lg overflow-hidden transition-shadow hover:shadow-md"
          >
            <div
              className={
                cover.length >= 4
                  ? 'grid grid-cols-4 aspect-[4/1] bg-secondary'
                  : 'aspect-[4/1] bg-secondary'
              }
            >
              {(cover.length >= 4 ? cover : cover.slice(0, 1)).map((url) => (
                // biome-ignore lint/a11y/useAltText: decorative cover
                <img
                  key={url}
                  src={safeImageUrl(getImageUrl(url))}
                  loading="lazy"
                  className="w-full h-full object-cover"
                />
              ))}
            </div>
            <div className="flex flex-col gap-1 p-3 md:p-4">
              <h3 className="font-brand text-lg truncate">
                {collection.name || collection.contractAddress}
              </h3>
              <span className="text-sm text-muted-foreground">
                {Number(collection.totalItems ?? 0).toLocaleString('en-US')}{' '}
                items ·{' '}
                {Number(collection.totalOwners ?? 0).toLocaleString('en-US')}{' '}
                owners
              </span>
            </div>
          </Link>
        );
      })}
    </div>
  );
}
