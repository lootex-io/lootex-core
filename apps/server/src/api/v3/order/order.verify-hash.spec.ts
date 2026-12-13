/**
 * Review 3, T15: `IS_VERIFY_ORDER=false` switched off the check that the hash
 * an order is stored under is the one Seaport computes from its parameters,
 * so an order could be stored under any hash (another order's: squatting;
 * events of that hash then applied to the wrong row). There is no switch.
 */
import { readFileSync, readdirSync, statSync } from 'fs';
import { join } from 'path';
import { ActiveChainConfig } from '@/common/utils/chain.config';
import { OrderService } from './order.service';

const order = {
  chainId: `${ActiveChainConfig.id}`,
  exchangeAddress: ActiveChainConfig.contracts.seaport[0],
  hash: `0x${'11'.repeat(32)}`,
  endTime: `${Math.floor(Date.now() / 1000) + 3600}`,
} as any;

describe('T15: the order hash is always checked', () => {
  it.each([['false'], ['true'], [undefined]])(
    'IS_VERIFY_ORDER=%s: an order whose hash is not its parameters\' hash is refused',
    async (setting) => {
      const service: any = Object.assign(Object.create(OrderService.prototype), {
        logger: { debug: jest.fn(), log: jest.fn(), warn: jest.fn(), error: jest.fn() },
        configService: { get: jest.fn((key: string) => (key === 'IS_VERIFY_ORDER' ? setting : undefined)) },
      });
      service.assertOrderTarget = jest.fn();
      service.assertOrderShape = jest.fn(async () => ({
        kind: 'listing',
        nft: { token: '0x' + 'ab'.repeat(20), identifier: '1' },
      }));
      service.assertCollectionOfferTarget = jest.fn(async () => undefined);
      service.getOrderHash = jest.fn(async () => `0x${'22'.repeat(32)}`);
      // everything after the hash check would pass
      service.assertOffererHoldsOfferedNfts = jest.fn(async () => undefined);
      service.assertNotDeadOnChain = jest.fn(async () => undefined);
      service.seaportOrderRepository = { findOne: jest.fn(async () => null) };
      service.calculateSeaportOrderPrice = jest.fn(async () => '1');
      service.syncMissingOrderAssets = jest.fn(async () => undefined);

      await expect(service.checkOrderBeforeStoring(order)).rejects.toMatchObject({
        status: 400,
        message: 'Invalid order hash',
      });
      expect(service.getOrderHash).toHaveBeenCalled();
    },
  );

  it('no server source reads IS_VERIFY_ORDER', () => {
    const root = join(__dirname, '../../..');
    const hits: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) {
          if (name !== 'node_modules') walk(path);
        } else if (
          name.endsWith('.ts') &&
          !name.endsWith('.spec.ts') &&
          readFileSync(path, 'utf8').includes('IS_VERIFY_ORDER')
        ) {
          hits.push(path.slice(root.length + 1));
        }
      }
    };
    walk(root);
    expect(hits).toEqual([]);
  });
});
