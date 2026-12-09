import type {
  GetCollectionTradingBoardParams,
  TradingBoardTimeRange,
} from '@/sdk/exports/api/endpoints/collection';

/**
 * The trading board's query (review 5, GAP 1a): e2e/tests/30-client-contract
 * sends it for every tab below.
 */
export const TRADING_BOARD_TABS = [
  { value: 'one_day', label: '1d' },
  { value: 'one_week', label: '7d' },
  { value: 'one_month', label: '30d' },
] as const satisfies readonly { value: TradingBoardTimeRange; label: string }[];
export type TradingBoardTab = (typeof TRADING_BOARD_TABS)[number]['value'];

export const tradingBoardQueryParams = ({
  timeRange,
  chainId,
}: {
  timeRange: TradingBoardTab;
  chainId: number;
}): GetCollectionTradingBoardParams => ({
  timeRange,
  chainId,
  page: 1,
  limit: 20,
  isAllCollection: true,
});
