import { expect, it } from 'vitest';
import { Marketplace } from './marketplace';
import type { Client } from '../client';
import type { FulfillOrdersParams } from './types';

it.each([0, -1, 0.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1])(
  'rejects invalid batch size %s before any approval or network calls',
  async (maxOrdersPerTx) => {
    const market = new Marketplace({ client: {} as Client });
    await expect(market.fulfillOrders({
      orders: [{}, {}], maxOrdersPerTx,
    } as FulfillOrdersParams)).rejects.toThrow(/maxOrdersPerTx/);
  },
);

it('refuses empty fulfillments', async () => {
  const market = new Marketplace({ client: {} as Client });
  await expect(market.fulfillOrders({ orders: [] } as unknown as FulfillOrdersParams))
    .rejects.toThrow(/No orders/);
});
