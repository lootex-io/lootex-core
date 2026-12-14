import { Button } from '@/components/ui/button';
import { apiClient } from '@/lib/lootex';
import { cn } from '@/lib/utils';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { RefreshCwIcon } from 'lucide-react';

export function HardRefresh({
  assetId,
  compact = false,
}: { assetId?: string; compact?: boolean }) {
  const queryClient = useQueryClient();
  const refresh = useMutation({
    mutationFn: (id: string) => apiClient.assets.syncAsset(id),
    retry: false,
    onSuccess: (updated, id) => {
      queryClient.setQueryData(['full-asset', { assetId: id }], updated);
      void queryClient.invalidateQueries({ queryKey: ['nfts'] });
      void queryClient.invalidateQueries({
        queryKey: ['collection-directory'],
      });
    },
  });
  const limited =
    refresh.error && 'status' in refresh.error && refresh.error.status === 429;
  return (
    <div
      className={cn(
        'flex items-center justify-between gap-2',
        compact && 'flex-col',
      )}
    >
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="rounded-full bg-white"
        disabled={!assetId || refresh.isPending}
        onClick={(event) => {
          event.stopPropagation();
          if (assetId) refresh.mutate(assetId);
        }}
      >
        <RefreshCwIcon
          className={cn('size-4', refresh.isPending && 'animate-spin')}
        />
        {refresh.isPending ? 'Refreshing…' : 'Hard Refresh'}
      </Button>
      {refresh.variables === assetId && (
        <output
          className={cn(
            'text-xs text-muted-foreground',
            compact ? 'text-center' : 'text-right',
          )}
        >
          {refresh.isSuccess &&
            (refresh.data.assetImageUrl || refresh.data.assetAnimationUrl
              ? 'Metadata refreshed'
              : 'No image in metadata')}
          {refresh.isError &&
            (limited
              ? 'Try again later.'
              : 'Refresh failed. Existing metadata was kept.')}
        </output>
      )}
    </div>
  );
}
