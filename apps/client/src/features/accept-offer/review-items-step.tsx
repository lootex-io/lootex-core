import { ItemCell, PriceCell } from '@/components/data-cells';
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
} from '@/components/ui/accordion';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/collapsible';
import {
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormMessage,
} from '@/components/ui/form';
import { Input } from '@/components/ui/input';
import { lootex } from '@/lib/lootex';
import { defaultChain } from '@/lib/wagmi';
import { zodResolver } from '@hookform/resolvers/zod';
import { useQueries } from '@tanstack/react-query';
import { erc1155Abi } from '@/sdk/exports/abi';
import { type Asset, isErc1155Asset } from '@/sdk/exports/asset';
import { type OfferOrder, orderUnits } from '@/sdk/exports/order';
import { ChevronDownIcon } from 'lucide-react';
import { useMemo } from 'react';
import { useForm, useWatch } from 'react-hook-form';
import { useConnection } from 'wagmi';
import { z } from 'zod';
import { offerBreakdown, offerLines } from './offer-breakdown';

const formSchema = z.object({
  offers: z.array(
    z.object({
      quantity: z.string().optional(),
    }),
  ),
});

export const ReviewItemsStep = ({
  order,
  assets,
  onSubmit,
  isPending,
  blocked = false,
}: {
  order: OfferOrder;
  assets: Asset[];
  onSubmit: ({ offers }: { offers: { quantity?: string }[] }) => void;
  isPending: boolean;
  /** Continue stays off (a price change not accepted, an item refused) */
  blocked?: boolean;
}) => {
  const { address } = useConnection();
  const account = address ? { address } : undefined;
  // unfilled units from the checked shape (S2), never consideration[0]
  const maxTotalQuantity = Number(orderUnits(order)?.available ?? 0n);

  const form = useForm<z.infer<typeof formSchema>>({
    resolver: zodResolver(formSchema),
    defaultValues: {
      offers: assets?.map(() => ({
        quantity: '1',
      })),
    },
  });

  const balances = useQueries({
    queries: assets.map((asset) => ({
      queryKey: [
        'balance',
        {
          contractAddress: asset.contractAddress,
          tokenId: asset.assetTokenId,
          account: account?.address,
        },
      ],
      queryFn: async () => {
        if (!account || !asset.assetTokenId) {
          throw new Error('No account or token id');
        }

        const balance = await lootex
          .getPublicClient({ chainId: defaultChain.id })
          .readContract({
            address: asset.contractAddress,
            abi: erc1155Abi,
            functionName: 'balanceOf',
            args: [
              account?.address as `0x${string}`,
              BigInt(asset.assetTokenId),
            ],
          });

        return Number(balance);
      },
      enabled:
        !!account &&
        !!asset.assetTokenId &&
        !!asset.contractAddress &&
        !!isErc1155Asset(asset),
    })),
  });

  const { offers } = useWatch({ control: form.control });

  // What the seller gives up and receives, read from the order itself (the
  // fee items it carries, paid out of the offer by the seller), not from the
  // fees the marketplace is configured with (R1). Undefined: Continue is off.
  const priceBreakdown = useMemo(
    () =>
      offerBreakdown(
        order,
        assets.map((_, index) => offers?.[index]?.quantity),
      ),
    [assets, order, offers],
  );

  // per item: what it brings the seller for the units typed, from the
  // checked shape (U11), not the order book's perPrice / priceSymbol
  const lines = useMemo(
    () =>
      offerLines(
        order,
        assets.map((_, index) => offers?.[index]?.quantity),
      ),
    [assets, order, offers],
  );

  return (
    <>
      <DialogHeader>
        <DialogTitle>Review Offer Details</DialogTitle>
      </DialogHeader>
      <Accordion
        type="single"
        collapsible
        defaultValue="items"
        className="overflow-auto"
      >
        <AccordionItem value="items">
          <AccordionTrigger className="pt-0">
            <div className="flex items-center gap-2">
              Items <Badge variant="outline">{assets?.length ?? 0}</Badge>
            </div>
          </AccordionTrigger>
          <AccordionContent>
            <Form {...form}>
              <div className="flex flex-col gap-2 max-h-[240px] py-1 overflow-y-auto">
                {assets.map((item, index) => (
                  <ItemCell
                    // biome-ignore lint/suspicious/noArrayIndexKey: <explanation>
                    key={index}
                    imageUrl={item.assetImageUrl}
                    title={`#${item.assetTokenId}`}
                    subtitle={item.assetName}
                  >
                    {isErc1155Asset(assets[index]) && (
                      <FormField
                        control={form.control}
                        name={`offers.${index}.quantity`}
                        render={({ field }) => (
                          <FormItem className="max-w-[60px] shrink-0">
                            <FormControl>
                              <Input
                                {...field}
                                type="number"
                                min={1}
                                max={Math.min(
                                  maxTotalQuantity,
                                  balances[index].data ?? 0,
                                )}
                              />
                            </FormControl>
                            <FormMessage />
                          </FormItem>
                        )}
                      />
                    )}
                    <PriceCell
                      exact
                      price={lines[index]?.price}
                      symbol={lines[index]?.symbol}
                    />
                  </ItemCell>
                ))}
              </div>
            </Form>
          </AccordionContent>
        </AccordionItem>
      </Accordion>
      {!priceBreakdown && (
        <p className="text-sm text-destructive">
          What you would receive can not be computed for these quantities.
          Check the quantities; this offer can not be accepted as entered.
        </p>
      )}
      {priceBreakdown && (
        <Collapsible>
          <CollapsibleTrigger className="w-full">
            <div className="flex justify-between">
              <div className="font-bold flex items-center gap-1">
                You will receive <ChevronDownIcon className="w-4 h-4" />
              </div>
              <PriceCell
                price={priceBreakdown.revenue.toFixed(18)}
                symbol={priceBreakdown.currency.symbol}
                exact
              />
            </div>
          </CollapsibleTrigger>
          <CollapsibleContent>
            <div className="flex flex-col gap-1 mt-2">
              <div className="flex justify-between">
                <div className="text-sm text-muted-foreground">
                  Original offer price
                </div>
                <div className="text-sm font-bold">
                  <PriceCell
                    price={priceBreakdown.totalPrice.toFixed(18)}
                    symbol={priceBreakdown.currency.symbol}
                    exact
                  />
                </div>
              </div>
              <div className="flex justify-between">
                <div className="text-sm text-muted-foreground">
                  Fees in this offer (paid from it)
                </div>
                <div className="text-sm font-bold">
                  <PriceCell
                    price={`${priceBreakdown.fees.toFixed(18)}`}
                    symbol={priceBreakdown.currency.symbol}
                    exact
                    negative
                  />
                </div>
              </div>
            </div>
          </CollapsibleContent>
        </Collapsible>
      )}
      <DialogFooter className="flex gap-2">
        <Button
          type="submit"
          size="lg"
          disabled={isPending || !priceBreakdown || blocked}
          isLoading={isPending}
          onClick={() => priceBreakdown && onSubmit({ offers: offers || [] })}
          className="font-brand"
        >
          Continue
        </Button>
      </DialogFooter>
    </>
  );
};
