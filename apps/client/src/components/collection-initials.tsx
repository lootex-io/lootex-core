import { cn } from '@/lib/utils';

const colors = [
  'bg-indigo-100 text-indigo-900',
  'bg-amber-100 text-amber-900',
  'bg-teal-100 text-teal-900',
  'bg-rose-100 text-rose-900',
  'bg-sky-100 text-sky-900',
  'bg-violet-100 text-violet-900',
];

/** Local fallback when a contract publishes no logo or the media host is down. */
export function CollectionInitials({
  name,
  className,
}: { name?: string; className?: string }) {
  const label = name?.trim() || '?';
  const words = label.replace(/([a-z])([A-Z])/g, '$1 $2').split(/\s+/);
  const letters = words.length > 1
    ? words.slice(0, 3).map((word) => Array.from(word)[0]).join('')
    : Array.from(label).slice(0, 2).join('');
  const color = (label.charCodeAt(0) + label.length) % colors.length;
  return (
    <span
      aria-hidden="true"
      className={cn('flex items-center justify-center font-brand uppercase', colors[color], className)}
    >
      {letters}
    </span>
  );
}
