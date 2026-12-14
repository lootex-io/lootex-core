import { CollectionInitials } from '@/components/collection-initials';
import { getImageUrl } from '@/lib/image';
import { cn } from '@/lib/utils';
import { safeImageUrl } from '@/utils/safe-url';
import { BadgeCheck } from 'lucide-react';
import Link from 'next/link';
import { IndexProgress, type MarketRow } from './indexing';

export function ProjectLogo({
  row,
  className,
}: { row: MarketRow; className?: string }) {
  return (
    <span
      className={cn(
        'relative block size-9 shrink-0 overflow-hidden rounded',
        className,
      )}
    >
      <CollectionInitials
        name={row.name}
        className="absolute inset-0 text-xs font-bold"
      />
      {row.logoImageUrl && (
        <img
          alt=""
          src={safeImageUrl(getImageUrl(row.logoImageUrl))}
          className="absolute inset-0 size-full bg-white object-cover"
          onError={(e) => {
            e.currentTarget.hidden = true;
          }}
        />
      )}
    </span>
  );
}

function Eth({ value }: { value?: number | null }) {
  if (value == null) return <>—</>;
  return (
    <>
      {value > 0 && value < 0.0001
        ? '<0.0001'
        : value.toLocaleString('en-US', { maximumFractionDigits: 4 })}{' '}
      <span className="text-neutral-500 text-[11px]">ETH</span>
    </>
  );
}

export function Rankings({
  rows,
  bySales,
}: { rows: MarketRow[]; bySales: boolean }) {
  const ranked = bySales
    ? [...rows].sort((a, b) => (b.openSeaSales ?? -1) - (a.openSeaSales ?? -1))
    : rows;
  const volumeClass = cn(
    'w-[104px] sm:w-36',
    bySales && 'hidden sm:table-cell',
  );
  const salesClass = cn('w-20 lg:w-28', !bySales && 'hidden sm:table-cell');
  return (
    <>
      <table className="w-full table-fixed text-right text-sm sm:text-base tabular-nums">
        <caption className="sr-only">
          Collections by OpenSea {bySales ? 'sales' : 'volume'}
        </caption>
        <thead className="text-[11px] text-neutral-500 tracking-wider uppercase [&_th]:font-normal [&_th]:pt-6 [&_th]:pb-2">
          <tr>
            <th className="text-left pl-8 sm:pl-14">Collection</th>
            <th className="hidden sm:table-cell w-24 lg:w-32">Floor</th>
            <th
              className={volumeClass}
              aria-sort={bySales ? undefined : 'descending'}
            >
              Volume {!bySales && '↓'}
            </th>
            <th
              className={salesClass}
              aria-sort={bySales ? 'descending' : undefined}
            >
              Sales {bySales && '↓'}
            </th>
            <th className="hidden md:table-cell w-24 lg:w-28">Owners</th>
            <th className="hidden lg:table-cell w-32 pr-3">Indexed</th>
          </tr>
        </thead>
        <tbody className="font-bold">
          {ranked.map((row, i) => (
            <tr
              key={row.slug}
              className="relative h-[60px] hover:bg-neutral-50 focus-within:bg-neutral-50"
            >
              <th scope="row" className="text-left rounded-l-lg">
                <Link
                  prefetch={false}
                  href={`/collections/${row.slug}`}
                  className="flex items-center min-w-0 after:absolute after:inset-0 focus-visible:after:ring-2"
                >
                  <span className="shrink-0 w-8 sm:w-14 sm:text-center text-neutral-400 font-black sm:text-lg">
                    {String(i + 1).padStart(2, '0')}
                  </span>
                  <ProjectLogo row={row} />
                  <span className="ml-2 truncate">{row.name}</span>
                  {row.isVerified && (
                    <BadgeCheck
                      aria-label="Curated collection"
                      className="size-[18px] ml-1 shrink-0 fill-blue-500 text-white"
                    />
                  )}
                </Link>
              </th>
              <td className="hidden sm:table-cell">
                <Eth value={row.openSeaFloor} />
              </td>
              <td className={volumeClass}>
                <Eth value={row.openSeaVolume} />
              </td>
              <td className={salesClass}>
                {row.openSeaSales?.toLocaleString('en-US') ?? '—'}
              </td>
              <td className="hidden md:table-cell">
                {row.openSeaOwners?.toLocaleString('en-US') ?? '—'}
              </td>
              <td className="hidden lg:table-cell pr-3 rounded-r-lg">
                {row.indexing?.indexed.toLocaleString('en-US')}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="mt-5 border-t pt-4 text-sm text-muted-foreground">
        <p>Market data from OpenSea · Blue checks mark curated contracts</p>
        <details className="mt-3">
          <summary className="cursor-pointer font-bold text-foreground">
            Indexing status
          </summary>
          <div className="grid gap-6 md:grid-cols-2 mt-5">
            {rows.map(
              (row) =>
                row.indexing && (
                  <div key={row.slug} className="space-y-2">
                    <strong className="text-foreground">{row.name}</strong>
                    <IndexProgress state={row.indexing} detail />
                  </div>
                ),
            )}
          </div>
        </details>
      </div>
    </>
  );
}
