'use client';

import {
  IndexProgress,
  useDirectory,
  volumeText,
} from '../collections/indexing';
import { CopyButton } from '@/components/copy-button';
import {
  CollectionCell,
  NumberCell,
  PercentageCell,
  PriceCell,
  UsdCell,
} from '@/components/data-cells';
import { Image } from '@/components/image';
import { Link } from '@/components/link';
import { ShareMenu } from '@/components/share-menu';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Separator } from '@/components/ui/separator';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/components/ui/tooltip';
import { defaultChain } from '@/lib/wagmi';
import { WETH9 } from '@/sdk/exports/token';
import { cn } from '@/lib/utils';
import { getBlockExplorerUrl } from '@/utils/block-explorer';
import { useOrigin } from '@/utils/use-origin';
import type { LootexCollection } from '@/sdk/exports/collection';
import { formatAddress } from '@/sdk/exports/utils';
import { ChevronDown, ExternalLinkIcon } from 'lucide-react';
import { safeImageUrl } from '@/utils/safe-url';
import { ProjectLogo } from '../collections/rankings';
import { useState } from 'react';
import {
  CreatorFeeDialog,
  type CreatorFeeSettings,
} from './creator-fee-dialog';

const AddressLink = ({
  address,
  name,
  slug,
  className,
}: {
  address: string;
  name: string;
  slug: string;
  className?: string;
}) => {
  const origin = useOrigin();

  return (
    <div className={cn('flex items-center', className)}>
      <TooltipProvider>
        <Tooltip>
          <TooltipTrigger asChild>
            <Link
              href={getBlockExplorerUrl(defaultChain.id, address)}
              className="font-bold text-sm"
            >
              {formatAddress(address)}
              <ExternalLinkIcon className="w-4 h-4" />
            </Link>
          </TooltipTrigger>
          <TooltipContent>
            <p>View on block explorer</p>
          </TooltipContent>
        </Tooltip>
      </TooltipProvider>
      <Separator orientation="vertical" className="h-4 ml-2 mr-1" />
      <TooltipProvider>
        <Tooltip>
          <TooltipTrigger asChild>
            <div>
              <CopyButton value={address} variant="ghost" size="icon-sm" />
            </div>
          </TooltipTrigger>
          <TooltipContent>
            <p>Copy contract address</p>
          </TooltipContent>
        </Tooltip>
      </TooltipProvider>
      <ShareMenu
        url={`${origin}/collections/${slug}`}
        title={name}
        size="icon-sm"
      />
    </div>
  );
};
export const Header = ({ data: collection }: { data: LootexCollection }) => {
  const [showStatsInMobile, setShowStatsInMobile] = useState(false);
  // the page is cached for a while, so keep what the owner just saved
  const [savedCreatorFee, setSavedCreatorFee] = useState<CreatorFeeSettings>();
  const data = { ...collection, ...savedCreatorFee };
  const project = useDirectory(data.isVerified).find(
    (row) => row.slug === data.slug,
  );

  if (project?.indexing) {
    return (
      <header className="shrink-0 mb-2">
        {project.openSeaBanner && (
          <img
            src={safeImageUrl(`${project.openSeaBanner}?w=1920`)}
            alt=""
            onError={(e) => {
              const original = safeImageUrl(project.openSeaBanner);
              if (original && e.currentTarget.src !== original)
                e.currentTarget.src = original;
              else e.currentTarget.hidden = true;
            }}
            className="w-full h-[11vh] md:h-[19vh] max-h-[208px] object-cover rounded-xl mb-[-16px] md:mb-[-24px] [@media(max-height:620px)]:hidden"
          />
        )}
        <div className="flex gap-3 md:gap-5 items-end pl-1.5">
          <ProjectLogo
            row={project}
            className="size-14 md:size-[84px] rounded-xl ring-4 ring-white"
          />
          <div className="flex-1 min-w-0 flex items-center gap-2 pb-1">
            <CollectionCell
              collection={data}
              showLogo={false}
              isLink={false}
              titleComponent="h1"
              titleClassName="text-lg md:text-2xl font-bold tracking-tight"
              className="max-w-full min-w-0"
            />
            <CreatorFeeDialog collection={data} onSaved={setSavedCreatorFee} />
          </div>
          <AddressLink
            address={data.contractAddress}
            name={data.name}
            slug={data.slug}
            className="hidden md:flex text-muted-foreground"
          />
        </div>
        <div className="mt-4 flex items-center justify-between sm:justify-start gap-2 md:gap-9 px-3 sm:px-4 py-3 md:py-4 border rounded-xl overflow-x-auto whitespace-nowrap">
          {[
            ['Floor', volumeText(project.openSeaFloor)],
            ['24h volume', volumeText(project.openSeaVolume)],
            ['24h sales', project.openSeaSales?.toLocaleString('en-US')],
            ['Owners', project.openSeaOwners?.toLocaleString('en-US')],
            ['Indexed', project.indexing.indexed.toLocaleString('en-US')],
          ].map(([label, value]) => (
            <div
              key={label}
              className={cn(
                label === 'Indexed' && 'hidden sm:block',
                label === 'Owners' && 'hidden min-[365px]:block',
              )}
            >
              <p className="text-[11px] text-muted-foreground uppercase tracking-wide">
                {label}
              </p>
              <strong className="block mt-1 text-sm sm:text-base tabular-nums">
                {value ?? '—'}
              </strong>
            </div>
          ))}
          {data.bestCollectionOffer?.hasBestCollectionOrder && (
            <div>
              <p className="text-[11px] text-muted-foreground uppercase">
                Best offer
              </p>
              <PriceCell
                price={data.bestCollectionOffer.bestSeaportOrder?.perPrice?.toString()}
                symbol={
                  data.bestCollectionOffer.priceSymbol ??
                  WETH9[defaultChain.id].symbol
                }
              />
            </div>
          )}
          {data.isCreatorFee && Number(data.creatorFee) > 0 && (
            <div>
              <p className="text-[11px] text-muted-foreground uppercase">
                Creator fee
              </p>
              <PercentageCell percentage={data.creatorFee} />
            </div>
          )}
          <span className="hidden md:block ml-auto text-xs text-muted-foreground">
            Market data from OpenSea
          </span>
        </div>
        <details className="mt-2 text-xs text-muted-foreground">
          <summary className="cursor-pointer w-fit">
            Indexing{' '}
            {project.indexing.scanned < project.indexing.total ||
            project.indexing.pendingChunks
              ? 'in progress'
              : 'complete'}
            {project.imageCount != null &&
              ` · ${project.imageCount.toLocaleString('en-US')} image URLs`}
          </summary>
          <div className="py-3 max-w-xl space-y-2">
            <IndexProgress state={project.indexing} detail />
            <p>
              Market data comes from OpenSea. Ownership is indexed separately.
              Image counts include all stored URLs. Choose Hard Refresh on a
              token to fetch its metadata.
            </p>
            <AddressLink
              address={data.contractAddress}
              name={data.name}
              slug={data.slug}
              className="md:hidden"
            />
          </div>
        </details>
      </header>
    );
  }

  return (
    <div className="flex justify-between flex-col gap-2 md:gap-4 md:flex-row md:flex-wrap">
      <div className="flex items-start gap-4 min-w-0">
        <div className="w-9 h-9 md:w-[60px] md:h-[60px] relative">
          {data.logoImageUrl ? (
            <Image
              src={data.logoImageUrl || ''}
              alt={data.name}
              fill
              className="w-full h-full rounded md:rounded-md"
            />
          ) : (
            <div className="w-full h-full rounded md:rounded-md" />
          )}
        </div>
        <div className="flex flex-col gap-1 items-start flex-1 min-w-0">
          <div className="flex items-center gap-1 max-w-full">
            <div className="flex items-center gap-1">
              <CollectionCell
                collection={data}
                showLogo={false}
                titleComponent="h1"
                titleClassName="text-lg md:text-xl font-brand truncate"
                className="max-w-[160px] sm:max-w-[340px] md:max-w-none"
                showMintingTag
              />
            </div>
            <Button
              className="md:hidden flex-shrink-0"
              variant="ghost"
              size="icon"
              onClick={() => setShowStatsInMobile(!showStatsInMobile)}
            >
              <ChevronDown />
            </Button>
          </div>
          <AddressLink
            address={data.contractAddress}
            name={data.name}
            slug={data.slug}
            className="hidden md:flex"
          />
        </div>
        <CreatorFeeDialog collection={data} onSaved={setSavedCreatorFee} />
      </div>
      <AddressLink
        address={data.contractAddress}
        name={data.name}
        slug={data.slug}
        className={cn('md:hidden', showStatsInMobile ? 'flex' : 'hidden')}
      />
      <div
        className={cn(
          'flex items-center gap-2 md:gap-5',
          showStatsInMobile ? 'flex overflow-x-auto' : 'hidden md:flex',
        )}
      >
        <div className="flex flex-col gap-1 md:gap-2">
          <p className="text-xs md:text-sm text-muted-foreground">Floor</p>
          <PriceCell
            className="text-base md:text-xl font-bold"
            price={data.floorPrice?.toString()}
            symbol={data?.priceSymbol}
          />
        </div>
        {data.bestCollectionOffer?.hasBestCollectionOrder && (
          <div className="flex flex-col gap-1 md:gap-2">
            <p className="text-xs md:text-sm text-muted-foreground">
              Best Offer
            </p>
            <PriceCell
              className="text-base md:text-xl font-bold"
              price={data.bestCollectionOffer?.bestSeaportOrder?.perPrice?.toString()}
              symbol={
                data.bestCollectionOffer?.priceSymbol ??
                WETH9[defaultChain.id].symbol
              }
            />
          </div>
        )}
        <div className="flex flex-col gap-1 md:gap-2">
          <p className="text-xs md:text-sm text-muted-foreground">24H Vol.</p>
          <UsdCell
            className="text-base md:text-xl font-bold"
            // @ts-ignore
            number={data.oneDayTradingVolume?.toString()}
          />
        </div>
        <div className="flex flex-col gap-1 md:gap-2">
          <p className="text-xs md:text-sm text-muted-foreground">Total Vol.</p>
          <UsdCell
            className="text-base md:text-xl font-bold"
            number={data.totalVolume?.toString()}
          />
        </div>
        <div className="flex flex-col gap-1 md:gap-2">
          <p className="text-xs md:text-sm text-muted-foreground">Listed</p>
          <PercentageCell
            className="text-base md:text-xl font-bold"
            // @ts-ignore
            percentage={(data.listingPercents * 100)?.toString()}
          />
        </div>
        <div className="flex flex-col gap-1 md:gap-2">
          <p className="text-xs md:text-sm text-muted-foreground">Owners</p>
          <NumberCell
            className="text-base md:text-xl font-bold"
            number={data.totalOwners?.toString()}
          />
        </div>
        {data.isCreatorFee && Number(data.creatorFee) > 0 && (
          <div className="flex flex-col gap-1 md:gap-2">
            <p className="text-xs md:text-sm text-muted-foreground">
              Creator Fee
            </p>
            <PercentageCell
              className="text-base md:text-xl font-bold"
              percentage={data.creatorFee}
            />
          </div>
        )}
      </div>
    </div>
  );
};
