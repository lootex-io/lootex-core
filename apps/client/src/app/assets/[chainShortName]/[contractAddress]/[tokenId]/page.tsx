import { AssetTemplate } from '@/features/asset';
import { serverApiClient } from '@/lib/lootex-server';
import { populateMetadata } from '@/utils/metadata';
import { routeParam } from '@/utils/route-param';
import { notFound } from 'next/navigation';

export async function generateMetadata({
  params,
}: {
  params: { chainShortName: string; contractAddress: string; tokenId: string };
}) {
  try {
    // each route value is checked and encoded as one path segment (X3)
    const data = await serverApiClient().assets.getAsset({
      chainShortName: routeParam(params.chainShortName) as string,
      contractAddress: routeParam(params.contractAddress) as string,
      tokenId: routeParam(params.tokenId) as string,
    });
    return populateMetadata({
      title: data.assetName,
      description: data.assetDescription,
      imageUrl: data.assetImageUrl,
      // reached only when getAsset accepted every value (pattern-checked, X3)
      canonicalPath: `/assets/${params.chainShortName}/${params.contractAddress}/${params.tokenId}`,
    });
  } catch (error) {
    return {};
  }
}

export const revalidate = 60;
export default async function AssetPage({
  params: { chainShortName, contractAddress, tokenId },
}: {
  params: { chainShortName: string; contractAddress: string; tokenId: string };
}) {
  try {
    // an invalid value is refused before any request (X3) -> 404
    const asset = await serverApiClient().assets.getAsset({
      chainShortName: routeParam(chainShortName) as string,
      contractAddress: routeParam(contractAddress) as string,
      tokenId: routeParam(tokenId) as string,
    });
    return (
      <div className="container mx-auto max-w-screen-xl h-[calc(100dvh-56px)]">
        <AssetTemplate asset={asset} />
      </div>
    );
  } catch (error) {
    notFound();
  }
}
