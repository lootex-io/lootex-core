import { lootex } from '@/lib/lootex';
import { defaultChain } from '@/lib/wagmi';
import { erc1155Abi, erc721Abi } from '@/sdk/exports/abi';
import { type LootexOrder, asOfferOrder, getOrderShape } from '@/sdk/exports/order';
import { ItemKind } from '@/sdk/order/order-shape';
import { useQuery } from '@tanstack/react-query';

/**
 * Whether `viewer` holds what the offer asks for: the token of an item offer
 * (ERC-721 owner / ERC-1155 balance), any token of the contract for an
 * ERC-721 collection offer. An ERC-1155 collection offer can not be checked
 * without an index of the viewer's tokens: the accept modal's selection step
 * lists what they hold, so it counts as held.
 */
export const useHoldsOfferNft = (order?: LootexOrder, viewer?: `0x${string}`) =>
  useQuery({
    queryKey: ['holds-offer-nft', order?.hash, viewer],
    enabled: !!order && !!viewer && !!asOfferOrder(order),
    queryFn: async () => {
      if (!order || !viewer) return false;
      const { kind, nft } = getOrderShape(order);
      const client = lootex.getPublicClient({ chainId: defaultChain.id });
      const token = nft.token as `0x${string}`;
      if (kind === 'collection-offer') {
        if (nft.itemType === ItemKind.ERC1155_WITH_CRITERIA) return true;
        const balance = await client.readContract({
          address: token,
          abi: erc721Abi,
          functionName: 'balanceOf',
          args: [viewer],
        });
        return balance > 0n;
      }
      if (nft.itemType === ItemKind.ERC1155) {
        const balance = await client.readContract({
          address: token,
          abi: erc1155Abi,
          functionName: 'balanceOf',
          args: [viewer, BigInt(nft.identifier)],
        });
        return balance > 0n;
      }
      const owner = await client.readContract({
        address: token,
        abi: erc721Abi,
        functionName: 'ownerOf',
        args: [BigInt(nft.identifier)],
      });
      return `${owner}`.toLowerCase() === viewer.toLowerCase();
    },
  });
