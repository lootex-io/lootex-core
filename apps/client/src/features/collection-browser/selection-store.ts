import type { Asset } from '@/sdk/exports/asset';
import { create } from 'zustand';
import { createJSONStorage, persist } from 'zustand/middleware';

/** Also the most orders one checkout reads (features/cart). */
export const maxSelectedItems = 20;

// mapAssetToItem keeps every field of the asset (the transfer / sell modals
// are given the selection as assets)
type Item = Asset & {
  orderHash: `0x${string}`;
  perPrice: string;
  priceSymbol: string;
};

type SelectionStore = {
  selectedItems: Item[]; //assetid
  setSelectedItems: (assets: Asset[]) => void;
  selectItem: (asset: Asset) => void;
  removeItem: (asset: Asset) => void;
  removeItemByOrderHash: (orderHash: `0x${string}`) => void;
  removeItemsByOrderHashes: (orderHashes: `0x${string}`[]) => void;
  checkIsSelected: (asset: Asset) => boolean;
  toggleItem: (asset: Asset) => void;
  clear: () => void;
};

const mapAssetToItem = (asset: Asset): Item => {
  return {
    ...asset,
    assetId: asset.assetId,
    assetImageUrl: asset.assetImageUrl,
    assetName: asset.assetName,
    assetTokenId: asset.assetTokenId,
    orderHash: asset.order?.listing?.hash ?? '0x',
    // per unit (the field used to hold the listing's total price): what the
    // cart shows and the purchase modal compares (U11)
    perPrice:
      (
        asset.order?.listing?.perPrice ?? asset.order?.listing?.price
      )?.toString() ?? '0',
    priceSymbol: asset.order?.listing?.priceSymbol ?? '',
  };
};

export const useSelectionStore = create<SelectionStore>()((set, get) => ({
  selectedItems: [],
  setSelectedItems: (assets) =>
    set({ selectedItems: assets.map(mapAssetToItem) }),
  selectItem: (asset) =>
    set((state) => ({
      selectedItems:
        state.selectedItems.length < maxSelectedItems
          ? [...state.selectedItems, mapAssetToItem(asset)]
          : state.selectedItems,
    })),
  // compared by order and asset (an object made by mapAssetToItem is never
  // identical to a stored one, so this used to remove nothing)
  removeItem: (asset) =>
    set((state) => ({
      selectedItems: state.selectedItems.filter(
        (i) =>
          i.orderHash !== mapAssetToItem(asset).orderHash ||
          i.assetId !== asset.assetId,
      ),
    })),
  toggleItem: (asset) =>
    set((state) => ({
      selectedItems: state.selectedItems.some(
        (item) =>
          item.orderHash === mapAssetToItem(asset).orderHash &&
          item.assetId === asset.assetId,
      )
        ? state.selectedItems.filter(
            (i) =>
              i.orderHash !== mapAssetToItem(asset).orderHash ||
              i.assetId !== asset.assetId,
          )
        : [...state.selectedItems, mapAssetToItem(asset)],
    })),
  removeItemByOrderHash: (orderHash) =>
    set((state) => ({
      selectedItems: state.selectedItems.filter(
        (i) => i.orderHash !== orderHash,
      ),
    })),
  removeItemsByOrderHashes: (orderHashes) =>
    set((state) => ({
      selectedItems: state.selectedItems.filter(
        (i) => !orderHashes.includes(i.orderHash),
      ),
    })),
  clear: () => set({ selectedItems: [] }),
  checkIsSelected: (asset) => {
    const selectedItems = get().selectedItems;

    return selectedItems.some(
      (i) =>
        i.orderHash === mapAssetToItem(asset).orderHash &&
        i.assetId === asset.assetId,
    );
  },
}));
