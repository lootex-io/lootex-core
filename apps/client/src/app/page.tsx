import Homepage from '@/features/homepage';
import type { HomepageCollection } from '@/features/homepage/collection-cards';
import { serverApiClient } from '@/lib/lootex-server';

// Rendered per request: the collection list comes from the API, which is not
// reachable while the app is being built.
export const dynamic = 'force-dynamic';

export default async function Home() {
  let collections: HomepageCollection[] = [];
  try {
    const data = await serverApiClient().explore.collections({ page: 1, limit: 12 });
    collections = data.collections;
  } catch {
    // API not reachable: the page still renders, with the empty state
  }

  return <Homepage collections={collections} />;
}
