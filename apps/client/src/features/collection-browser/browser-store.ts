import { defaultChain } from '@/lib/wagmi';
import { create } from 'zustand';
import { createJSONStorage, persist } from 'zustand/middleware';

export type DisplayMode = 'grid' | 'list';

type UiStore = {
  isSidebarOpen: boolean;
  setIsSidebarOpen: (isOpen: boolean) => void;
  isMobileSidebarOpen: boolean;
  setIsMobileSidebarOpen: (isOpen: boolean) => void;
  isActivityOpen: boolean;
  setIsActivityOpen: (isOpen: boolean) => void;
  isMyItemsOpen: boolean;
  setIsMyItemsOpen: (isOpen: boolean) => void;
  displayMode: DisplayMode;
  setDisplayMode: (mode: DisplayMode) => void;
};

// Keep filters and activity available but give artwork the initial width.
const panelsOpen = defaultChain.name !== 'Ethereum';

export const useUiStore = create<UiStore>()(
  persist(
    (set) => ({
      isSidebarOpen: panelsOpen,
      setIsSidebarOpen: (isOpen) => set({ isSidebarOpen: isOpen }),
      isMobileSidebarOpen: false,
      setIsMobileSidebarOpen: (isOpen) => set({ isMobileSidebarOpen: isOpen }),
      isActivityOpen: panelsOpen,
      setIsActivityOpen: (isOpen) => set({ isActivityOpen: isOpen }),
      isMyItemsOpen: panelsOpen,
      setIsMyItemsOpen: (isOpen) => set({ isMyItemsOpen: isOpen }),
      displayMode: 'grid',
      setDisplayMode: (mode) => set({ displayMode: mode }),
    }),
    {
      name: 'ui-store',
      storage: createJSONStorage(() => localStorage),
    },
  ),
);
