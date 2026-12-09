/**
 * Second review S15 (bulk create is all or nothing) and S18 (collection
 * offers only for an importable NFT collection).
 */
import { HttpException } from '@nestjs/common';
import { ActiveChainConfig } from '@/common/utils/chain.config';
import { OrderService } from './order.service';

declare const describe: any, it: any, expect: any, jest: any, afterEach: any;

const NFT = '0xfc8e7bda94874f6baa591dd70af0fda1fca201ab';
const WETH = '0x4200000000000000000000000000000000000006';

const serviceWith = (collaborators: Record<string, unknown>): OrderService =>
  Object.assign(Object.create(OrderService.prototype), {
    logger: { debug: jest.fn(), warn: jest.fn(), error: jest.fn() },
    ...collaborators,
  });

describe('POST orders/bulk is all or nothing (S15)', () => {
  const order = (hash: string) => ({ hash }) as any;

  const withSteps = (failOn?: string) => {
    const steps: string[] = [];
    const sequelizeInstance = {
      transaction: jest.fn(async (work: (t: unknown) => Promise<unknown>) => {
        steps.push('transaction');
        return work({});
      }),
    };
    const service = serviceWith({ sequelizeInstance });
    jest.spyOn(service as any, 'checkOrderBeforeStoring').mockImplementation(async (o: any) => {
      steps.push(`check ${o.hash}`);
      if (o.hash === failOn) throw new HttpException('Offerer does not own it', 400);
      return { order: o };
    });
    // review 9 S1: the per-asset cap reads the order book (its own tests: order.per-asset-cap.review9.spec.ts)
    jest.spyOn(service as any, 'assertPerAssetCap').mockResolvedValue(undefined);
    jest.spyOn(service as any, 'insertCheckedOrder').mockImplementation(async ({ order: o }: any) => {
      steps.push(`insert ${o.hash}`);
      return { order: o, id: o.hash, assetIds: [] };
    });
    jest.spyOn(service as any, 'afterOrderStored').mockImplementation(async (o: any) => {
      steps.push(`after ${o.hash}`);
      return { hash: o.hash };
    });
    return { service, steps, sequelizeInstance };
  };

  it('checks every order before storing any, in one transaction', async () => {
    const { service, steps } = withSteps();
    const result = await service.createOrders([order('0xa'), order('0xb')]);
    expect(steps).toEqual([
      'check 0xa',
      'check 0xb',
      'transaction',
      'insert 0xa',
      'insert 0xb',
      'after 0xa',
      'after 0xb',
    ]);
    expect(result).toEqual([{ hash: '0xa' }, { hash: '0xb' }]);
  });

  it('stores nothing when one order fails a check', async () => {
    const { service, steps, sequelizeInstance } = withSteps('0xb');
    await expect(service.createOrders([order('0xa'), order('0xb')])).rejects.toBeInstanceOf(
      HttpException,
    );
    expect(sequelizeInstance.transaction).not.toHaveBeenCalled();
    expect(steps.filter((s) => s.startsWith('insert'))).toEqual([]);
  });

  it('refuses the same order twice in one request', async () => {
    const { service, sequelizeInstance } = withSteps();
    await expect(service.createOrders([order('0xA'), order('0xa')])).rejects.toThrow(/twice/);
    expect(sequelizeInstance.transaction).not.toHaveBeenCalled();
  });
});

describe('collection offers only for an importable NFT collection (S18)', () => {
  const saved = process.env;
  afterEach(() => {
    process.env = saved;
  });
  const shape = (token: string, itemType = 4) =>
    ({ kind: 'collection-offer', nft: { token, itemType } }) as any;
  const serviceFor = (known: boolean, standard: 'ERC721' | 'ERC1155' | null | Error) =>
    serviceWith({
      collectionRepository: { findOne: jest.fn(async () => (known ? { id: 'c' } : null)) },
      gatewayService: {
        nativeNftInterfaceOf: jest.fn(async () => {
          if (standard instanceof Error) throw standard;
          return standard;
        }),
      },
    });

  it('accepts a known collection and an ERC-721 / ERC-1155 contract', async () => {
    await expect(serviceFor(true, null).assertCollectionOfferTarget(shape(NFT))).resolves.toBeUndefined();
    await expect(serviceFor(false, 'ERC721').assertCollectionOfferTarget(shape(NFT))).resolves.toBeUndefined();
    await expect(
      serviceFor(false, 'ERC1155').assertCollectionOfferTarget(shape(NFT, 5)),
    ).resolves.toBeUndefined();
  });

  it('refuses an ERC-20, an EOA, the wrong standard, and a contract outside the whitelist', async () => {
    await expect(serviceFor(false, null).assertCollectionOfferTarget(shape(WETH))).rejects.toMatchObject({
      status: 400,
    });
    await expect(serviceFor(false, 'ERC1155').assertCollectionOfferTarget(shape(NFT, 4))).rejects.toMatchObject({
      status: 400,
    });
    process.env = {
      ...saved,
      [`NFT_POLLER_WHITELIST_${ActiveChainConfig.name.toUpperCase()}`]: NFT,
    };
    await expect(
      serviceFor(true, 'ERC721').assertCollectionOfferTarget(shape(`0x${'12'.repeat(20)}`)),
    ).rejects.toMatchObject({ status: 400 });
  });

  it('answers 503 (stores nothing) when the chain can not be asked', async () => {
    await expect(
      serviceFor(false, new Error('rpc down')).assertCollectionOfferTarget(shape(NFT)),
    ).rejects.toMatchObject({ status: 503 });
  });

  it('does not concern listings and item offers', async () => {
    const service = serviceFor(false, null);
    await expect(
      service.assertCollectionOfferTarget({ kind: 'offer', nft: { token: WETH, itemType: 2 } } as any),
    ).resolves.toBeUndefined();
  });
});
