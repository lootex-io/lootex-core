/**
 * Review 4 (W8, B11 trait API): GET traits/account-owned
 *  - without ownerAddresses the query ran with an unbound `:ownerAddresses`
 *    replacement (a 500 for any anonymous caller);
 *  - a checksummed (mixed-case) address, which the DTO accepts, never matched
 *    the lower-case owner_address rows.
 */
import { TraitService } from './trait.service';

// @types/jest is not installed in this workspace; declare the globals used here.
declare const describe: any, it: any, expect: any, jest: any;

const COLLECTION_ID = '6f1c1f2e-0000-4000-8000-000000000001';

const make = () => {
  const query = jest.fn().mockResolvedValue([]);
  const service = new TraitService({ query } as any, null, null);
  return { service, query };
};

describe('TraitService.getTraitsByCollectionUserOwned', () => {
  it('no owner addresses: no query, empty traits', async () => {
    const { service, query } = make();
    for (const ownerAddresses of [undefined, []]) {
      await expect(
        service.getTraitsByCollectionUserOwned({
          collectionId: COLLECTION_ID,
          ownerAddresses,
        } as any),
      ).resolves.toEqual({ traits: {} });
    }
    expect(query).not.toHaveBeenCalled();
  });

  it('owner addresses are compared in lower case', async () => {
    const { service, query } = make();
    await service.getTraitsByCollectionUserOwned({
      collectionId: COLLECTION_ID,
      ownerAddresses: ['0xAbCdEf0123456789aBCdEF0123456789abcDEF01'],
    } as any);
    expect(query).toHaveBeenCalled();
    for (const call of query.mock.calls) {
      expect(call[1].replacements.ownerAddresses).toEqual([
        '0xabcdef0123456789abcdef0123456789abcdef01',
      ]);
    }
  });
});
