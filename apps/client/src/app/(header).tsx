'use client';

import './globals.css';
import { ConnectButton } from '@/components/connect-button';
import { Button } from '@/components/ui/button';
import { Sheet, SheetContent, SheetTrigger } from '@/components/ui/sheet';
import SocialLinks from '@/features/homepage/social-links';
import { SearchBar } from '@/features/search-bar/search-bar';
import { defaultChain } from '@/lib/wagmi';
import { config } from '@/lib/config';
import { safeUrl } from '@/utils/safe-url';
import { Menu } from 'lucide-react';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { useConnection } from 'wagmi';

export const Header = () => {
  const { address } = useConnection();
  const account = address ? { address } : undefined;
  const [isSheetOpen, setIsSheetOpen] = useState(false);

  const [isSearchOpen, setIsSearchOpen] = useState(false);
  const links = config.header.links.filter(
    (link) => link.url !== '/collections',
  );
  const [isMounted, setIsMounted] = useState(false);

  useEffect(() => {
    setIsMounted(true);
  }, []);

  return (
    <nav className="h-16 px-4 sm:px-6 flex justify-between gap-2 items-center sticky top-0 border-b bg-white z-20">
      <div className="flex items-center gap-4 min-w-0">
        <Link
          href="/"
          className="truncate text-xl sm:text-2xl font-black tracking-[-0.055em] uppercase"
        >
          {['NFT Marketplace', 'Lootex', 'Lootex Core'].includes(
            config.appName,
          ) ? (
            <img
              src={config.appLogo}
              width={110}
              height={30}
              alt="Lootex"
              className="w-[82px] sm:w-[110px] h-auto"
            />
          ) : (
            config.appName
          )}
        </Link>
        {links.map((link) => (
          <Link
            key={link.url}
            href={safeUrl(link.url) ?? '#'}
            className="hidden lg:block text-sm font-bold"
          >
            {link.label}
          </Link>
        ))}
      </div>
      <SearchBar open={isSearchOpen} setOpen={setIsSearchOpen} />
      <div className="flex shrink-0 items-center gap-2 sm:gap-4">
        <span
          title={defaultChain.name}
          className="text-neutral-500 text-xs font-bold hidden min-[375px]:block"
        >
          {defaultChain.name === 'Ethereum' ? (
            <svg
              viewBox="0 0 20 32"
              className="w-3 h-5"
              fill="currentColor"
              role="img"
              aria-label={defaultChain.name}
            >
              <title>{defaultChain.name}</title>
              <path d="M10 0 0 16.5 10 22.5 20 16.5ZM0 18.5 10 32 20 18.5 10 24.5Z" />
              <path
                fill="#fff"
                opacity=".35"
                d="M10 0 0 16.5 10 22.5ZM0 18.5 10 32V24.5Z"
              />
            </svg>
          ) : (
            defaultChain.name
          )}
        </span>
        {isMounted && (
          <>
            <ConnectButton
              buttonText={
                <span className="whitespace-nowrap">
                  Connect
                  <span className="hidden min-[365px]:inline"> Wallet</span>
                </span>
              }
            />
            {account && (
              <Link href={`/users/${account.address}`} className="leading-none">
                <Button
                  variant="outline"
                  className="w-8 h-8 md:w-10 md:h-10 rounded-full"
                >
                  <div className="w-7 h-7 md:w-9 md:h-9 rounded-full bg-gradient-to-br from-blue-500 to-purple-500" />
                </Button>
              </Link>
            )}
          </>
        )}

        {links.length > 0 && (
          <Sheet open={isSheetOpen} onOpenChange={setIsSheetOpen}>
            <SheetTrigger asChild>
              <Button variant="ghost" size="icon" className="lg:hidden">
                <Menu size={32} strokeWidth={3} />
              </Button>
            </SheetTrigger>
            <SheetContent side="right" className="flex">
              <div className="flex flex-col items-start gap-2 mt-8 flex-1 self-stretch">
                {links.map((link) => (
                  <Button
                    key={link.url}
                    variant="ghost"
                    asChild
                    className="font-brand"
                    onClick={() => setIsSheetOpen(false)}
                  >
                    <Link
                      href={safeUrl(link.url) ?? '#'}
                      className="font-brand"
                    >
                      {link.label}
                    </Link>
                  </Button>
                ))}
                <SocialLinks className="mt-auto self-stretch justify-end pt-2 border-t" />
              </div>
            </SheetContent>
          </Sheet>
        )}
      </div>
    </nav>
  );
};
