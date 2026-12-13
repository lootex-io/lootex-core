import { config } from '@/lib/config';
import { safeUrl } from '@/utils/safe-url';
import Link from 'next/link';

export const Footer = () => (
  <footer className="mt-10 py-6 border-t flex flex-wrap items-center gap-4 text-xs text-muted-foreground">
    <span className="mr-auto">{config.footer.copyright}</span>
    {config.footer.columns
      .flatMap((column) => column.links)
      .filter((link) => link.url !== '#')
      .map((link) => (
        <Link
          key={link.url}
          href={safeUrl(link.url) ?? '#'}
          className="hover:underline"
        >
          {link.label}
        </Link>
      ))}
  </footer>
);
