import { CollectionCell, PriceCell, UsdCell } from '@/components/data-cells';
import { Image } from '@/components/image';
import { Button } from '@/components/ui/button';
import { Dialog, DialogOverlay, DialogPortal } from '@/components/ui/dialog';
import InfiniteScroll from '@/components/ui/infinte-scroll';
import { Input } from '@/components/ui/input';
import { useDebounce } from '@/hooks/use-debounce';
import { apiClient } from '@/lib/lootex';
import { defaultChain } from '@/lib/wagmi';
import { useItemsQuery } from '@/lib/use-items-query';
import { cn } from '@/lib/utils';
import * as DialogPrimitive from '@radix-ui/react-dialog';
import type { LootexCollection } from '@/sdk/exports/collection';
import { ArrowRight, Loader2, SearchIcon, XIcon } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import { useDirectory, volumeText } from '../collections/indexing';
import { ProjectLogo } from '../collections/rankings';
import { searchCollectionsQueryParams } from './query-params';

export const SearchBar = ({
  open,
  setOpen,
}: {
  open: boolean;
  setOpen: (open: boolean) => void;
}) => {
  const [inputValue, setInputValue] = useState('');
  const debouncedValue = useDebounce(inputValue, 300);

  const directory = useDirectory(open);
  const keyword = inputValue
    .trim()
    .toLowerCase()
    .replace(/^https:\/\/(?:www\.)?opensea\.io\/collection\//, '')
    .split(/[/?#]/)[0];
  const matches = directory.filter((row) =>
    [
      row.name,
      row.slug,
      row.openSeaSlug,
      row.contractAddress,
      row.name
        .split(/\s+/)
        .map((word) => word[0])
        .join(''),
    ].some((value) => value?.toLowerCase().includes(keyword)),
  );

  const params = searchCollectionsQueryParams({
    keywords: debouncedValue,
    chainId: defaultChain.id,
  });

  const itemsQuery = useItemsQuery<
    typeof apiClient.explore.collections,
    LootexCollection,
    'collections'
  >({
    params,
    itemsKey: 'collections',
    queryKey: ['search-collections', params],
    queryFn: apiClient.explore.collections,
    enabled: open && directory.length === 0,
  });

  return (
    <>
      <button
        type="button"
        aria-label="Search collections"
        onClick={() => setOpen(true)}
        className="ml-auto md:mx-4 flex h-9 md:w-[40vw] md:max-w-md shrink-0 items-center gap-2 rounded-full px-2 md:px-3 md:bg-neutral-100/80 text-sm text-neutral-600 hover:bg-neutral-100"
      >
        <SearchIcon className="size-4" />
        <span className="hidden md:block truncate">
          Search by collection name or address
        </span>
        <ArrowRight className="hidden md:block ml-auto size-4" />
      </button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogPortal>
          <DialogOverlay />
          <DialogPrimitive.Content
            className={cn(
              'fixed left-[50%] top-2 z-50 grid w-full max-w-xl translate-x-[-50%] gap-4 border bg-background shadow-lg duration-200 data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95 data-[state=closed]:slide-out-to-left-1/2 data-[state=closed]:slide-out-to-top-[48%] data-[state=open]:slide-in-from-left-1/2 data-[state=open]:slide-in-from-top-[48%] rounded-lg',
            )}
          >
            <DialogPrimitive.Title className="sr-only">
              Search collections
            </DialogPrimitive.Title>
            <div className="flex flex-col h-[520px] max-h-[90dvh] gap-2 w-full p-3 overflow-hidden">
              <div className="flex items-center gap-2">
                <Input
                  placeholder="Search collection name or address"
                  value={inputValue}
                  onChange={(e) => setInputValue(e.target.value)}
                />
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label="Close search"
                  onClick={() => setOpen(false)}
                >
                  <XIcon className="w-4 h-4" />
                </Button>
              </div>
              {directory.length ? (
                <div className="flex-1 overflow-y-auto">
                  <p className="px-2 py-3 text-xs text-muted-foreground">
                    Collections · OpenSea 24h volume
                  </p>
                  {matches.map((row) => (
                    <Link
                      key={row.slug}
                      href={`/collections/${row.slug}`}
                      prefetch={false}
                      onClick={() => setOpen(false)}
                      className="flex gap-2 items-center px-2 py-2 hover:bg-secondary rounded-lg"
                    >
                      <ProjectLogo row={row} />
                      <CollectionCell
                        collection={row}
                        isLink={false}
                        showLogo={false}
                        className="min-w-0"
                      />
                      <span className="text-xs ml-auto whitespace-nowrap">
                        {volumeText(row.openSeaVolume)}
                      </span>
                    </Link>
                  ))}
                  {!matches.length && (
                    <p className="px-2 py-4 text-muted-foreground">
                      No collections found
                    </p>
                  )}
                </div>
              ) : (
                <div className="flex-1 overflow-y-auto">
                  <div className="grid">
                    <div className="grid grid-cols-[1fr,100px] md:grid-cols-[1fr,100px,100px] gap-4 items-center px-2 py-2 text-sm text-muted-foreground font-medium">
                      <div>Collection</div>
                      <div className="text-right">Floor Price</div>
                      <div className="text-right hidden md:block">
                        Total Vol.
                      </div>
                    </div>
                    {!itemsQuery.items?.length && !itemsQuery.isFetching && (
                      <div className="text-center text-muted-foreground py-4">
                        No results found
                      </div>
                    )}
                    {(itemsQuery.items ?? []).map((item) => (
                      <Link
                        key={item.slug}
                        href={`/collections/${item.slug}`}
                        className="grid grid-cols-[1fr,100px] md:grid-cols-[1fr,100px,100px] gap-4 items-center py-2 px-2 hover:bg-secondary/80 transition-colors duration-200 rounded-md group"
                        onClick={() => setOpen(false)}
                      >
                        <div className="flex items-center gap-2 min-w-0">
                          <Image
                            src={item.logoImageUrl ?? ''}
                            alt={item.name}
                            className="shrink-0 w-9 h-9 rounded"
                          />
                          <CollectionCell
                            isLink={false}
                            collection={item}
                            showLogo={false}
                            titleClassName="truncate font-bold max-w-[200px] md:max-w-[300px]"
                          />
                        </div>
                        <div className="text-right">
                          <PriceCell
                            price={item.orderInfo?.floorPrice?.toString()}
                            symbol={item.priceSymbol}
                          />
                        </div>
                        <div className="text-right hidden md:block">
                          <UsdCell
                            number={item.orderInfo?.totalVolume?.toString()}
                          />
                        </div>
                      </Link>
                    ))}
                  </div>
                  <InfiniteScroll
                    hasMore={itemsQuery.hasNextPage}
                    isLoading={itemsQuery.isFetching}
                    next={itemsQuery.fetchNextPage}
                    threshold={0}
                  >
                    {itemsQuery.isFetching && (
                      <Loader2 className="my-4 h-6 w-6 animate-spin mx-auto" />
                    )}
                  </InfiniteScroll>
                </div>
              )}
            </div>
          </DialogPrimitive.Content>
        </DialogPortal>
      </Dialog>
    </>
  );
};
