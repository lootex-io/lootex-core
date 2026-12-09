/**
 * Review 4, U6 via W3-handoff item 7 (W8): the contract import of
 * POST assets/:chain/:contract/sync (ContractService.updateAssetsByQueue →
 * _insertThirdNfts) built asset rows from token metadata without bounds, and
 * TraitService.normalizeTraits / updateAssetsTraits were a copy of TraitDao
 * without the U6 cap that also wrote every trait into a debug log
 * (JSON.stringify of all assets: the baseline crashed with "Invalid string
 * length" on 250k attributes). Also: the owner rows (asset_as_eth_account)
 * were handed to bulkCreate as an un-awaited promise.
 */
import { ContractService } from './contract.service';
import { TraitService } from '@/api/v3/trait/trait.service';
import { METADATA_LIMITS } from '@/core/dao/metadata-limits';

// @types/jest is not installed in this workspace; declare the globals used here.
declare const describe: any, it: any, expect: any, jest: any;

const HUGE = 250_000;
const hugeAttributes = () =>
  Array.from({ length: HUGE }, (_, i) => ({ trait_type: `t${i}`, value: `v${i}` }));

const traitServiceWith = () => {
  const bulkCreate = jest.fn().mockResolvedValue([]);
  const sequelize = { transaction: jest.fn(async (fn: (t: unknown) => unknown) => fn({})) };
  const service = new TraitService(
    sequelize as any,
    { destroy: jest.fn().mockResolvedValue(0), bulkCreate } as any,
    {} as any,
  );
  const debug = jest.fn();
  (service as any).logger = { debug, log: jest.fn(), warn: jest.fn(), error: jest.fn() };
  return { service, bulkCreate, debug };
};

describe('TraitService delegates to the bounded TraitDao (U6)', () => {
  it('normalizeTraits keeps at most METADATA_LIMITS.traits of 250k attributes', () => {
    const { service } = traitServiceWith();
    expect(service.normalizeTraits(hugeAttributes()).length).toBeLessThanOrEqual(METADATA_LIMITS.traits);
    expect(service.normalizeTraits(JSON.stringify(hugeAttributes())).length).toBeLessThanOrEqual(
      METADATA_LIMITS.traits,
    );
  });

  it('updateAssetsTraits writes at most METADATA_LIMITS.traits rows and never logs the traits', async () => {
    const { service, bulkCreate, debug } = traitServiceWith();
    await service.updateAssetsTraits([
      { assetId: 'a1', collectionId: 'c1', traits: hugeAttributes() as any },
    ]);
    expect(bulkCreate).toHaveBeenCalledTimes(1);
    expect(bulkCreate.mock.calls[0][0].length).toBeLessThanOrEqual(METADATA_LIMITS.traits);
    for (const call of debug.mock.calls) {
      expect(String(call[0]).length).toBeLessThan(1_000);
    }
  });
});

describe('ContractService._insertThirdNfts bounds the metadata (U6)', () => {
  it('the on-chain fallback (no image in the API metadata) is bounded too', async () => {
    const assetBulkCreate = jest.fn(async (rows: any[]) =>
      rows.map((row, i) => ({ ...row, id: `asset-${i}`, createdAt: new Date() })),
    );
    const gateway = {
      nativeGetOwnerOf: jest.fn().mockResolvedValue(null),
      getNftByTokenIdByContractOnChain: jest.fn().mockResolvedValue({
        tokenUri: `https://example.com/${'u'.repeat(10_000)}`,
        metadata: {
          name: 'n'.repeat(100_000),
          description: 'd'.repeat(1_000_000),
          image: `https://example.com/${'i'.repeat(100_000)}`,
          attributes: hugeAttributes(),
        },
      }),
    };
    const { service: traitService } = traitServiceWith();
    const service = new ContractService(
      {} as any, {} as any, { bulkCreate: assetBulkCreate } as any, { bulkCreate: jest.fn() } as any,
      {} as any, {} as any, {} as any, gateway as any,
      { parseAnimationType: jest.fn().mockResolvedValue(null) } as any, traitService,
      {} as any, {} as any, {} as any, {} as any,
      { createBulkAssetExtra: jest.fn().mockResolvedValue([]) } as any,
    );
    (service as any).logger = { debug: jest.fn(), log: jest.fn(), warn: jest.fn(), error: jest.fn() };
    await service._insertThirdNfts(
      [{ tokenId: '8', tokenUri: '', contract: { contractType: 'ERC721' }, metadata: {} } as any],
      {
        chainId: 1868 as any,
        contractAddress: '0x00000000000000000000000000000000000000bb',
        contractId: 'contract-1',
        contractType: 'ERC721',
        collectionId: 'collection-1',
      },
    );
    const [row] = assetBulkCreate.mock.calls[0][0];
    expect(row.name.length).toBeLessThanOrEqual(METADATA_LIMITS.name);
    expect(row.description.length).toBeLessThanOrEqual(METADATA_LIMITS.description);
    expect((row.imageUrl ?? '').length).toBeLessThanOrEqual(METADATA_LIMITS.url);
    expect((row.tokenUri ?? '').length).toBeLessThanOrEqual(METADATA_LIMITS.url);
    expect(row.traits.length).toBeLessThanOrEqual(METADATA_LIMITS.traits);
  });

  it('bounded columns and traits, owner rows written as an array', async () => {
    const assetBulkCreate = jest.fn(async (rows: any[]) =>
      rows.map((row, i) => ({ ...row, id: `asset-${i}`, createdAt: new Date() })),
    );
    const ownerBulkCreate = jest.fn().mockResolvedValue([]);
    // review 9 S3: ERC-721 owner rows go through the one-row writer
    const replaceErc721Owner = jest.fn().mockResolvedValue(true);
    const gateway = {
      nativeGetOwnerOf: jest.fn().mockResolvedValue('0x00000000000000000000000000000000000000aa'),
      getAssetTotalOwners: jest.fn(),
      getNftByTokenIdByContractOnChain: jest.fn(),
    };
    const { service: traitService } = traitServiceWith();
    const service = new ContractService(
      {} as any, // contract
      {} as any, // blockchain
      { bulkCreate: assetBulkCreate } as any,
      { bulkCreate: ownerBulkCreate } as any,
      {} as any, // collection
      {} as any, // wallet
      {} as any, // sequelize
      gateway as any,
      { parseAnimationType: jest.fn().mockResolvedValue(null) } as any,
      traitService,
      {} as any,
      {} as any,
      {} as any,
      { replaceErc721Owner } as any, // assetDao
      { createBulkAssetExtra: jest.fn().mockResolvedValue([]) } as any,
    );
    (service as any).logger = { debug: jest.fn(), log: jest.fn(), warn: jest.fn(), error: jest.fn() };
    await service._insertThirdNfts(
      [
        {
          tokenId: '7',
          tokenUri: `https://example.com/${'u'.repeat(10_000)}`,
          contract: { contractType: 'ERC721' },
          metadata: {
            name: 'n'.repeat(100_000),
            description: 'd'.repeat(1_000_000),
            image: `https://example.com/${'i'.repeat(100_000)}`,
            external_url: `https://example.com/${'e'.repeat(100_000)}`,
            background_color: 'b'.repeat(10_000),
            animation_url: `https://example.com/${'a'.repeat(100_000)}`,
            attributes: hugeAttributes(),
          },
        } as any,
      ],
      {
        chainId: 1868 as any,
        contractAddress: '0x00000000000000000000000000000000000000bb',
        contractId: 'contract-1',
        contractType: 'ERC721',
        collectionId: 'collection-1',
      },
    );
    const [row] = assetBulkCreate.mock.calls[0][0];
    expect(row.name.length).toBeLessThanOrEqual(METADATA_LIMITS.name);
    expect(row.description.length).toBeLessThanOrEqual(METADATA_LIMITS.description);
    expect((row.imageUrl ?? '').length).toBeLessThanOrEqual(METADATA_LIMITS.url);
    expect((row.externalUrl ?? '').length).toBeLessThanOrEqual(METADATA_LIMITS.url);
    expect((row.animationUrl ?? '').length).toBeLessThanOrEqual(METADATA_LIMITS.url);
    expect((row.backgroundColor ?? '').length).toBeLessThanOrEqual(METADATA_LIMITS.backgroundColor);
    expect((row.tokenUri ?? '').length).toBeLessThanOrEqual(METADATA_LIMITS.url);
    expect(Array.isArray(row.traits)).toBe(true);
    expect(row.traits.length).toBeLessThanOrEqual(METADATA_LIMITS.traits);
    // the owner rows: written (awaited) with the ERC-721 owner, not a pending
    // promise; review 9 S3: one row per token through the one-row writer
    expect(ownerBulkCreate).not.toHaveBeenCalled();
    expect(replaceErc721Owner.mock.calls).toEqual([
      ['asset-0', '0x00000000000000000000000000000000000000aa', null, null],
    ]);
  });
});
