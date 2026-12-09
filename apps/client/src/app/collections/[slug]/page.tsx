import CollectionBrowser from '@/features/collection-browser';
import { serverApiClient } from '@/lib/lootex-server';
import { populateMetadata } from '@/utils/metadata';
import { routeParam } from '@/utils/route-param';
import type { LootexCollection } from '@/sdk/exports/collection';
import { notFound } from 'next/navigation';

export const revalidate = 30;

export async function generateMetadata({
  params,
}: {
  params: { slug: string };
}) {
  try {
    const data = await serverApiClient().collections.getCollection(
      routeParam(params.slug) as string,
    );
    return populateMetadata({
      title: data.name,
      description: data.description,
      imageUrl: data.bannerImageUrl,
      // reached only when getCollection accepted the slug (pattern-checked, X3)
      canonicalPath: `/collections/${params.slug}`,
    });
  } catch (error) {
    return {};
  }
}

export default async function CollectionPage({
  params,
}: {
  params: { slug: string };
}) {
  try {
    // the slug is checked and encoded as one path segment (X3); an
    // invalid one is refused before any request -> 404
    const data = (await serverApiClient().collections.getCollection(
      routeParam(params.slug) as string
    )) as LootexCollection & {
      isRevealable: boolean;
      canRevealAt: string;
      revealUrl: string;
      isStakeable: boolean;
      stakeUrl: string;
    };
    return <CollectionBrowser collection={data} />;
  } catch (error) {
    notFound();
  }
}
