'use client';

import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { useToast } from '@/hooks/use-toast';
import { withSignIn } from '@/lib/auth';
import { apiClient } from '@/lib/lootex';
import { tokens } from '@/lib/tokens';
import type { LootexCollection } from '@/sdk/exports/collection';
import { SEAPORT_ADDRESS } from '@/sdk/seaport/constants';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { useConnection } from 'wagmi';
import {
  MAX_CREATOR_FEE_PERCENT,
  creatorFeeForm,
  creatorFeeUpdate,
} from './creator-fee-form';

export type CreatorFeeSettings = Pick<
  LootexCollection,
  'isCreatorFee' | 'creatorFee' | 'creatorFeeAddress'
>;

export const CreatorFeeDialog = ({
  collection,
  onSaved,
}: {
  collection: LootexCollection;
  onSaved: (settings: CreatorFeeSettings) => void;
}) => {
  const { address } = useConnection();
  const { toast } = useToast();
  const router = useRouter();
  const queryClient = useQueryClient();
  const [isOpen, setIsOpen] = useState(false);
  const [isEnabled, setIsEnabled] = useState(false);
  const [recipient, setRecipient] = useState('');
  const [percent, setPercent] = useState('');

  // U2: the shared rules — a usable (never zero) recipient, at most 2
  // decimals, the cap of the order-shape module
  // decision 49: never the exchange, a currency or the collection's contract
  const deny = {
    exchanges: [SEAPORT_ADDRESS],
    currencies: tokens.map((token) => token.address),
    collectionContract: collection.contractAddress,
  };
  // review 8, Z13: the stored recipient may be refused (decision 58
  // switched its fee off): the fee can still be saved off with it
  const stored = collection.creatorFeeAddress ?? null;
  const form = creatorFeeForm({ isEnabled, recipient, percent, stored }, deny);

  const saveMutation = useMutation({
    mutationFn: async () => {
      const { settings } = creatorFeeForm(
        { isEnabled, recipient, percent, stored },
        deny,
      );
      if (!settings) {
        throw new Error(
          form.recipientError ?? form.percentError ?? 'Invalid creator fee',
        );
      }

      await withSignIn(async () =>
        apiClient.collections.updateCollection(
          creatorFeeUpdate(collection, settings),
        ),
      );

      return settings as CreatorFeeSettings;
    },
    onSuccess: (settings) => {
      toast({
        title: 'Creator fee saved',
        description: settings.isCreatorFee
          ? `New orders pay a ${settings.creatorFee}% creator fee.`
          : 'New orders pay no creator fee.',
      });
      onSaved(settings);
      setIsOpen(false);
      queryClient.invalidateQueries({
        queryKey: ['collection', collection.slug],
      });
      queryClient.invalidateQueries({ queryKey: ['nfts'] });
      queryClient.invalidateQueries({ queryKey: ['my-items'] });
      router.refresh();
    },
    onError: (error) => {
      toast({
        title: 'Error',
        description: error.message,
        variant: 'destructive',
      });
    },
  });

  if (
    !address ||
    address.toLowerCase() !== collection.ownerAddress?.toLowerCase()
  ) {
    return null;
  }

  return (
    <Dialog
      open={isOpen}
      onOpenChange={(open) => {
        if (open) {
          setIsEnabled(!!collection.isCreatorFee);
          setRecipient(collection.creatorFeeAddress ?? address);
          setPercent(Number(collection.creatorFee ?? 0).toString());
        }
        setIsOpen(open);
      }}
    >
      <DialogTrigger asChild>
        <Button variant="outline" size="sm">
          Creator fee
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Creator Fee</DialogTitle>
        </DialogHeader>
        <div className="flex flex-col gap-4">
          <div className="flex items-center justify-between">
            <Label htmlFor="creator-fee-enabled">Charge a creator fee</Label>
            <Switch
              id="creator-fee-enabled"
              checked={isEnabled}
              onCheckedChange={setIsEnabled}
            />
          </div>
          <div className="flex flex-col gap-2">
            <Label htmlFor="creator-fee-recipient">Recipient address</Label>
            <Input
              id="creator-fee-recipient"
              value={recipient}
              placeholder="0x..."
              onChange={(event) => setRecipient(event.target.value.trim())}
            />
            {form.recipientError && (
              <p className="text-xs text-destructive">{form.recipientError}</p>
            )}
          </div>
          <div className="flex flex-col gap-2">
            <Label htmlFor="creator-fee-percent">Fee (%)</Label>
            <Input
              id="creator-fee-percent"
              type="number"
              inputMode="decimal"
              min={0}
              max={MAX_CREATOR_FEE_PERCENT}
              step={0.01}
              value={percent}
              onChange={(event) => setPercent(event.target.value)}
            />
            {form.percentError && (
              <p className="text-xs text-destructive">{form.percentError}</p>
            )}
          </div>
        </div>
        <DialogFooter>
          <Button
            size="lg"
            className="font-brand"
            onClick={() => saveMutation.mutate()}
            isLoading={saveMutation.isPending}
            disabled={!form.isValid || saveMutation.isPending}
          >
            Save
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};
