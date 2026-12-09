import { cn } from '@/lib/utils';
import { safeUrl } from '@/utils/safe-url';
import NextLink, { type LinkProps } from 'next/link';
import { forwardRef } from 'react';

export const Link = forwardRef<
  HTMLAnchorElement,
  LinkProps & {
    className?: string;
    children?: React.ReactNode;
  }
>(({ href, className, children, ...props }, ref) => {
  // S14: every link this component renders passes safeUrl (https, loopback
  // http or an internal /route); anything else becomes '#'. An object href
  // is taken only as an internal route: a pathname, no scheme/host/href.
  const _href: LinkProps['href'] =
    typeof href === 'string'
      ? (safeUrl(href) ?? '#')
      : href &&
          typeof href === 'object' &&
          !href.protocol &&
          !href.host &&
          !href.hostname &&
          !href.href &&
          typeof href.pathname === 'string' &&
          href.pathname.startsWith('/') &&
          safeUrl(href.pathname)
        ? href
        : '#';

  const isExternal =
    typeof _href === 'string'
      ? _href.startsWith('http')
      : typeof _href === 'object' &&
        'href' in _href &&
        _href.href &&
        _href.href.startsWith('http');

  return (
    <NextLink
      ref={ref}
      href={_href}
      target={isExternal ? '_blank' : undefined}
      className={cn(
        'text-muted-foreground hover:text-foreground inline-flex gap-2 items-center',
        className,
      )}
      {...props}
    >
      {children}
    </NextLink>
  );
});

Link.displayName = 'Link';
