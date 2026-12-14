import { BadgeCheck } from 'lucide-react';
import { useDirectory, IndexProgress, volumeText } from '../collections/indexing';
import { CollectionInitials } from '@/components/collection-initials';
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
  const directory = useDirectory();
  const ranks = new Map(directory.map((row, index) => [row.slug, { row, index }]));
  const sorted = [...collections].sort((a, b) =>
    (ranks.get(a.slug)?.index ?? directory.length) - (ranks.get(b.slug)?.index ?? directory.length));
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
    <>
    {directory.length > 0 && (
      <p className="text-sm text-muted-foreground">
        OpenSea 24h volume ↓ · Blue checks mark curated contracts · Missing volumes appear last
      </p>
    )}
    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3 md:gap-4">
      {sorted.map((collection) => {
        const row = ranks.get(collection.slug)?.row;
        const images = [
          collection.featuredImageUrl,
          collection.bannerImageUrl,
          collection.logoImageUrl,
          ...(collection.featured ?? []).map((asset) => asset.imageUrl),
        ].filter((url): url is string => !!url);
        const officialCover = row?.openSeaBanner || row?.logoImageUrl;
        const cover = officialCover ? [officialCover] : images.slice(0, 4);

        return (
          <Link
            key={collection.id}
            href={`/collections/${collection.slug}`}
            className="flex flex-col bg-white rounded-lg overflow-hidden transition-shadow hover:shadow-md"
          >
            <div className="relative aspect-[3/1] w-full overflow-hidden">
              <CollectionInitials
                name={collection.name}
                className="absolute inset-0 text-4xl"
              />
              <div className={cover.length >= 4 ? 'absolute inset-0 grid grid-cols-4' : 'absolute inset-0'}>
                {(cover.length >= 4 ? cover : cover.slice(0, 1)).map((url) => (
                  <img
                    key={url}
                    alt=""
                    src={safeImageUrl(getImageUrl(url))}
                    loading="lazy"
                    className="w-full h-full min-h-0 bg-white object-cover opacity-0 transition-opacity"
                    ref={(image) => {
                      if (image?.complete && image.naturalWidth) image.style.opacity = '1';
                    }}
                    onLoad={(event) => { event.currentTarget.style.opacity = '1'; }}
                  />
                ))}
              </div>
            </div>
            <div className="flex flex-col gap-1 p-3 md:p-4">
              <div className="flex items-center gap-1">
                <h3 className="font-brand text-lg truncate">{collection.name || collection.contractAddress}</h3>
                {collection.isVerified && <BadgeCheck aria-label="Curated collection" className="size-5 shrink-0 fill-blue-600 text-white" />}
              </div>
              {row?.indexing ? (
                <div className="space-y-2">
                  <div className="flex justify-between text-sm">
                    <span className="text-muted-foreground">OpenSea · 24h</span>
                    <strong>{volumeText(row.openSeaVolume)}</strong>
                  </div>
                  <IndexProgress state={row.indexing} />
                </div>
              ) : (
                <span className="text-sm text-muted-foreground">
                  {Number(collection.totalItems ?? 0).toLocaleString('en-US')} items ·{' '}
                  {Number(collection.totalOwners ?? 0).toLocaleString('en-US')} indexed owners
                </span>
              )}
            </div>
          </Link>
        );
      })}
    </div>
    </>
  );
}
