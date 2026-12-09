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
      <TabsList>
        {TRADING_BOARD_TABS.map((tab) => (
          <TabsTrigger key={tab.value} value={tab.value}>
            {tab.label}
          </TabsTrigger>
        ))}
      </TabsList>
    </Tabs>
  );
};
