/**
 * R10: `PUT collections/:slug` let the owner of one collection row repoint it
 * at another contract and set fee fields that are not theirs to set:
 * chainId / chainShortName / contractAddress / slug / serviceFee /
 * officialAddress came from the request body. And `GET collections/:slug`
 * created a collection row for any `chain:address` slug a stranger typed.
 */
import { HttpException } from '@nestjs/common';
import { ActiveChainConfig } from '@/common/utils/chain.config';
import { CollectionController } from './collection.controller';
import { CollectionService } from './collection.service';
import { CollectionDao } from '@/core/dao/collection-dao';

const OWNER = '0x00000000000000000000000000000000000000aa';
const OTHER = '0x00000000000000000000000000000000000000bb';
const CONTRACT = '0x00000000000000000000000000000000000000cc';
const WETH = '0x00000000000000000000000000000000000000ee';
const SEAPORT = '0x00000000000000000000000000000000000000dd';

const collectionRow = () => {
  const values: Record<string, unknown> = {
    id: 'c1',
    slug: `soneium:${CONTRACT}`,
    chainId: ActiveChainConfig.id,
    chainShortName: 'soneium',
    contractAddress: CONTRACT,
    serviceFee: 0,
    officialAddress: null,
    ownerAccountId: 'a1',
  };
  return {
    values,
    ...values,
    set: jest.fn((key: string, value: unknown) => {
      values[key] = value;
    }),
    save: jest.fn(async () => undefined),
  };
};

const controllerWith = (row: ReturnType<typeof collectionRow>, isOwner = true) =>
  Object.assign(Object.create(CollectionController.prototype), {
    logger: { debug: jest.fn(), error: jest.fn() },
    collectionService: {
      getCollectionBySlug: jest.fn(async () => row),
      isAccountIsCollectionOwner: jest.fn(async () => isOwner),
    },
    // review 7, Y1: the cached answers are dropped from the cache store
    responseCache: { delByPattern: jest.fn(async () => 0) },
    // the real rule, with the currency table stubbed (one wrapped token)
    collectionDao: Object.assign(Object.create(CollectionDao.prototype), {
      sequelizeInstance: { query: jest.fn(async () => [{ address: WETH }]) },
    }),
  }) as CollectionController;

describe('PUT collections/:slug (R10)', () => {
  it('takes no identity or marketplace-fee fields from the body', async () => {
    const row = collectionRow();
    const controller = controllerWith(row);
    await controller.updateCollection(
      { slug: row.values.slug as string },
      {
        name: 'Renamed',
        description: 'd',
        creatorFee: 5,
        isCreatorFee: true,
        creatorFeeAddress: OWNER,
        // what an attacker adds
        chainId: '1',
        chainShortName: 'eth',
        contractAddress: OTHER,
        slug: 'stolen',
        serviceFee: 0,
        officialAddress: OTHER,
      } as any,
      { id: 'a1' } as any,
    );
    const setKeys = row.set.mock.calls.map(([key]) => key);
    for (const key of ['chainId', 'chainShortName', 'contractAddress', 'slug', 'serviceFee', 'officialAddress']) {
      expect(setKeys).not.toContain(key);
    }
    expect(row.values.contractAddress).toBe(CONTRACT);
    expect(row.values.name).toBe('Renamed');
    // stored as the canonical fixed-decimal text (review 3, T10)
    expect(row.values.creatorFee).toBe('5');
  });

  it('refuses a caller who is not the owner', async () => {
    const row = collectionRow();
    const controller = controllerWith(row, false);
    await expect(
      controller.updateCollection({ slug: 'x' }, { name: 'n' } as any, { id: 'a2' } as any),
    ).rejects.toBeInstanceOf(HttpException);
    expect(row.save).not.toHaveBeenCalled();
  });
});

const serviceWith = (collaborators: Record<string, unknown>): CollectionService =>
  Object.assign(Object.create(CollectionService.prototype), {
    logger: { debug: jest.fn(), error: jest.fn(), warn: jest.fn() },
    ...collaborators,
  });

describe('collection ownership and lookup (R10)', () => {
  it('the owner is read from the contract, not from the stored owner_address', async () => {
    // the check lives in CollectionDao.isAccountContractOwner (shared with
    // assets/syncCollection, second review S14); its real code runs here
    const collectionDao = (owner: string) =>
      Object.assign(Object.create(CollectionDao.prototype), {
        walletRepository: { findAll: jest.fn(async () => [{ address: OWNER }]) },
        // T10 (review 3): the check reads the chain uncached
        readContractOwner: jest.fn(async () => owner),
      });
    const service = (owner: string) =>
      serviceWith({
        accountRepository: {
          findOne: jest.fn(async () => ({ wallets: [{ address: OWNER }] })),
        },
        collectionRepository: {
          findOne: jest.fn(async () => ({ id: 'c1', ownerAddress: OWNER, contractAddress: CONTRACT })),
        },
        collectionDao: collectionDao(owner),
      });
    expect(await service(OTHER).isAccountIsCollectionOwner('a1', 'c1')).toBe(false);
    expect(await service(OWNER).isAccountIsCollectionOwner('a1', 'c1')).toBe(true);
  });

  it('GET collections/:slug does not create a row for an unknown slug', async () => {
    const findOrCreateCollection = jest.fn(async () => collectionRow());
    const service = serviceWith({
      collectionRepository: { findOne: jest.fn(async () => null) },
      collectionDao: { findOrCreateCollection },
    });
    expect(await service.getCollectionBySlug(`soneium:${OTHER}`)).toBeNull();
    expect(findOrCreateCollection).not.toHaveBeenCalled();
  });
});

/**
 * Review 3, T10: the owner check was cached for an hour, an omitted fee field
 * was reset to false / 0 / null, and `creatorFee: 0.0000001` was stored as
 * "1e-7" (which the order-shape check can not parse: every order on the
 * collection was then refused).
 */
describe('PUT collections/:slug fee fields and owner check (T10)', () => {
  const feeRow = () => {
    const row = collectionRow();
    Object.assign(row.values, {
      isCreatorFee: true,
      creatorFee: '2.5',
      creatorFeeAddress: OWNER,
    });
    Object.assign(row, row.values);
    return row;
  };

  it('keeps the stored fee fields a body does not carry', async () => {
    const row = feeRow();
    await controllerWith(row).updateCollection(
      { slug: row.values.slug as string },
      { name: 'Renamed' } as any,
      { id: 'a1' } as any,
    );
    expect(row.values.isCreatorFee).toBe(true);
    expect(row.values.creatorFee).toBe('2.5');
    expect(row.values.creatorFeeAddress).toBe(OWNER);
    expect(row.values.name).toBe('Renamed');
  });

  it('stores a supplied fee in canonical fixed-decimal form', async () => {
    for (const [sent, stored] of [
      [5, '5'],
      ['2.50', '2.5'],
      [0.1, '0.1'],
      ['0', '0'],
    ] as const) {
      const row = feeRow();
      await controllerWith(row).updateCollection(
        { slug: row.values.slug as string },
        { creatorFee: sent } as any,
        { id: 'a1' } as any,
      );
      expect(row.values.creatorFee).toBe(stored);
    }
  });

  it('refuses a fee above 10 % and keeps the row', async () => {
    const row = feeRow();
    await expect(
      controllerWith(row).updateCollection(
        { slug: row.values.slug as string },
        { creatorFee: '10.01' } as any,
        { id: 'a1' } as any,
      ),
    ).rejects.toBeInstanceOf(HttpException);
    expect(row.save).not.toHaveBeenCalled();
  });

  /**
   * Review 4, U2: the zero address (or a non-address) was stored as the fee
   * recipient; the client then treats the fee as absent while the server
   * requires it, and every listing / offer failed with `fee-changed`.
   */
  it('refuses a zero / invalid creatorFeeAddress and keeps the row (U2)', async () => {
    for (const bad of [
      '0x0000000000000000000000000000000000000000',
      '0x0',
      'not-an-address',
      '0x00000000000000000000000000000000000000zz',
    ]) {
      const row = feeRow();
      await expect(
        controllerWith(row).updateCollection(
          { slug: row.values.slug as string },
          { creatorFeeAddress: bad } as any,
          { id: 'a1' } as any,
        ),
      ).rejects.toBeInstanceOf(HttpException);
      expect(row.save).not.toHaveBeenCalled();
      expect(row.values.creatorFeeAddress).toBe(OWNER);
    }
  });

  it('a stored zero recipient is no recipient: an enabled fee is refused until one is set (U2)', async () => {
    const row = feeRow();
    Object.assign(row.values, { creatorFeeAddress: '0x0000000000000000000000000000000000000000' });
    Object.assign(row, row.values);
    await expect(
      controllerWith(row).updateCollection(
        { slug: row.values.slug as string },
        { creatorFee: '3' } as any,
        { id: 'a1' } as any,
      ),
    ).rejects.toBeInstanceOf(HttpException);
    // a usable one, mixed case, is stored lowercase
    const fixed = feeRow();
    await controllerWith(fixed).updateCollection(
      { slug: fixed.values.slug as string },
      { creatorFeeAddress: '0x00000000000000000000000000000000000000AB' } as any,
      { id: 'a1' } as any,
    );
    expect(fixed.values.creatorFeeAddress).toBe('0x00000000000000000000000000000000000000ab');
  });

  /**
   * Review 4, orchestrator default (NOT yet confirmed by the product owner):
   * the configured Seaport contract, the chain's wrapped native token and
   * the collection's own contract can not be the creator fee recipient (a
   * fee paid to them is lost or makes every order unfillable).
   */
  it('refuses Seaport, the wrapped native token and the collection contract as recipient', async () => {
    ActiveChainConfig.contracts.seaport.push(SEAPORT);
    try {
      for (const bad of [SEAPORT.toUpperCase().replace('0X', '0x'), WETH, CONTRACT]) {
        const row = feeRow();
        await expect(
          controllerWith(row).updateCollection(
            { slug: row.values.slug as string },
            { creatorFeeAddress: bad } as any,
            { id: 'a1' } as any,
          ),
        ).rejects.toBeInstanceOf(HttpException);
        expect(row.save).not.toHaveBeenCalled();
      }
      const ok = feeRow();
      await controllerWith(ok).updateCollection(
        { slug: ok.values.slug as string },
        { creatorFeeAddress: OTHER } as any,
        { id: 'a1' } as any,
      );
      expect(ok.values.creatorFeeAddress).toBe(OTHER);
    } finally {
      ActiveChainConfig.contracts.seaport.splice(
        ActiveChainConfig.contracts.seaport.indexOf(SEAPORT),
        1,
      );
    }
  });

  it('the DTO refuses 1e-7, a third decimal, a sign and junk', async () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { plainToInstance } = require('class-transformer');
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { validate } = require('class-validator');
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { CollectionUpdateDTO } = require('./collection.dto');
    const errorsOf = async (creatorFee: unknown) =>
      (await validate(plainToInstance(CollectionUpdateDTO, { creatorFee })))
        .map((e: any) => e.property)
        .filter((p: string) => p === 'creatorFee');
    for (const bad of [0.0000001, '1e-7', '2.555', '-1', '-0', 'abc', '', '101', NaN, {}, []]) {
      expect([bad, await errorsOf(bad)]).toEqual([bad, ['creatorFee']]);
    }
    for (const good of [0, 2.5, '2.5', '2.50', '10', null, undefined]) {
      expect([good, await errorsOf(good)]).toEqual([good, []]);
    }
  });

  it('a former owner is refused at once: the chain is read uncached', async () => {
    const getContractOwner = jest.fn(async () => OWNER); // stale cache
    const readContractOwner = jest.fn(async () => OTHER); // the chain now
    const dao = Object.assign(Object.create(CollectionDao.prototype), {
      walletRepository: { findAll: jest.fn(async () => [{ address: OWNER }]) },
      getContractOwner,
      readContractOwner,
    }) as CollectionDao;
    expect(await dao.isAccountContractOwner('a1', CONTRACT)).toBe(false);
    expect(readContractOwner).toHaveBeenCalled();
    expect(getContractOwner).not.toHaveBeenCalled();
  });

  it('nobody owns a contract without owner(): the zero-address wallet is not its owner', async () => {
    const dao = Object.assign(Object.create(CollectionDao.prototype), {
      walletRepository: {
        findAll: jest.fn(async () => [{ address: '0x0000000000000000000000000000000000000000' }]),
      },
      gatewayService: { getContractOwnerOnChain: jest.fn(async () => [{ ownerAddress: null }]) },
    }) as CollectionDao;
    expect(await dao.isAccountContractOwner('a1', CONTRACT)).toBe(false);
  });
});
