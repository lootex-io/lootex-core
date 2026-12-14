import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { TRADING_BOARD_TABS } from './query-params';

export const TimeRangeTabs = ({
  value,
  onValueChange,
}: {
  value: string;
  onValueChange: (value: string) => void;
}) => {
  return (
    <Tabs value={value} onValueChange={onValueChange}>
      <TabsList aria-label="Ranking period" className="h-8 sm:h-7">
        {TRADING_BOARD_TABS.map((tab) => (
          <TabsTrigger
            className="h-7 sm:h-6 text-xs uppercase min-w-10 rounded-full text-neutral-600"
            key={tab.value}
            value={tab.value}
          >
            {tab.label}
          </TabsTrigger>
        ))}
      </TabsList>
    </Tabs>
  );
};
