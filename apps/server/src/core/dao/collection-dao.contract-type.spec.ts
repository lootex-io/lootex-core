/**
 * Review 3 (syncAssetOnChain, unreviewed before): a new contract row took its
 * token standard from `_getContractType`, which calls `balanceOf(address)`:
 * an ERC-20 answers that too and was recorded as ERC-721, so an asset of it
 * could be imported and an item offer naming it as an "ERC-721" stored. A new
 * row is now created only for a contract that declares ERC-721 / ERC-1155
 * through ERC-165, with the declared standard.
 */
import { CollectionDao } from './collection-dao';
import { ContractType } from '@/core/third-party-api/gateway/constants';

const ADDRESS = '0x00000000000000000000000000000000000000cc';

const daoWith = (declared: 'ERC721' | 'ERC1155' | null, probed: ContractType) => {
  const create = jest.fn(async (values: Record<string, unknown>) => ({ id: 'k1', ...values }));
  const dao = Object.assign(Object.create(CollectionDao.prototype), {
    logger: { debug: jest.fn(), error: jest.fn(), warn: jest.fn() },
    contractRepository: { findOne: jest.fn(async () => null), create },
    blockchainRepository: { findOne: jest.fn(async () => ({ id: 'b1' })) },
    gatewayService: {
      getContractInfoOnChain: jest.fn(async () => [
        { name: 'Token', symbol: 'TKN', contractType: probed },
      ]),
      nativeNftInterfaceOf: jest.fn(async () => declared),
      getContractTotalSupply: jest.fn(async () => 1),
    },
  }) as CollectionDao;
  return { dao, create };
};

describe('CollectionDao.findOrCreateContract: the standard is what ERC-165 declares', () => {
  it('an ERC-20 (balanceOf(address) answers, no ERC-165) gets no contract row', async () => {
    const { dao, create } = daoWith(null, ContractType.ERC721);
    await expect(dao.findOrCreateContract('1868' as any, ADDRESS)).rejects.toThrow(/ERC-165/);
    expect(create).not.toHaveBeenCalled();
  });

  it('a caller-supplied or probed type never overrides the declared one', async () => {
    const { dao, create } = daoWith('ERC1155', ContractType.ERC721);
    await dao.findOrCreateContract('1868' as any, ADDRESS, {
      name: 'n',
      symbol: 's',
      contractType: ContractType.ERC721,
    });
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ schemaName: ContractType.ERC1155 }),
    );
  });

  it('a declared ERC-721 is stored as ERC721', async () => {
    const { dao, create } = daoWith('ERC721', ContractType.UNKNOWN);
    await dao.findOrCreateContract('1868' as any, ADDRESS);
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ schemaName: ContractType.ERC721 }),
    );
  });
});
