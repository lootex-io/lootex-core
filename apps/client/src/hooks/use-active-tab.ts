import { useRouter, useSearchParams } from 'next/navigation';
import { useEffect, useState } from 'react';

/**
 * The tab a URL names, when it is one of `tabs`; otherwise the default
 * (review 5, orchestrator default NOT yet confirmed by the product owner:
 * the client drops what it does not know from a link, so a stale or
 * hand-edited `?activeTab=` opens the default tab, not an empty one).
 */
export const resolveTab = (
  fromUrl: string | null,
  tabs: readonly string[] | undefined,
  defaultTab: string,
): string => {
  if (fromUrl === null) return defaultTab;
  if (tabs && !tabs.includes(fromUrl)) return defaultTab;
  return fromUrl;
};

export const useActiveTab = ({
  defaultTab,
  syncWithUrl = false,
  activeTabKey = 'activeTab',
  tabs,
}: {
  defaultTab: string;
  syncWithUrl: boolean;
  activeTabKey?: string;
  /** the tabs that exist; a URL value outside them opens `defaultTab` */
  tabs?: readonly string[];
}) => {
  const searchParams = useSearchParams();
  const router = useRouter();
  const activeTabSearchParam = searchParams.get(activeTabKey);

  const [activeTab, setActiveTab] = useState<string>(
    syncWithUrl ? resolveTab(activeTabSearchParam, tabs, defaultTab) : defaultTab,
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: <explanation>
  useEffect(() => {
    if (syncWithUrl) {
      router.replace(`?${activeTabKey}=${encodeURIComponent(activeTab)}`);
    }
  }, [activeTab]);

  return { activeTab, setActiveTab };
};
