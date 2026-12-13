import { isImportableNftContract, nftWhitelistEnvName, parseNftWhitelist } from './nft-whitelist';

declare const describe: any, it: any, expect: any;

describe('project-specific whitelist', () => {
  const contract = '0x' + 'a'.repeat(40);
  const key = nftWhitelistEnvName();
  const permits = isImportableNftContract as (address: string, token?: string) => boolean;
  it('keeps the allowed project separate from its startup seed', () => {
    const old = process.env[key];
    try {
      process.env[key] = contract + ':12:12@10-19';
      expect(permits(contract)).toBe(false); // contract-wide criteria
      expect(permits(contract, '9')).toBe(false);
      expect(permits(contract.toUpperCase(), '10')).toBe(true);
      expect(permits(contract, '19')).toBe(true);
      expect(permits(contract, '20')).toBe(false);
      expect(permits(contract, '12x')).toBe(false);
      process.env[key] = contract + ':12:12';
      expect(permits(contract)).toBe(true);
      expect(permits(contract, '500')).toBe(true);
    } finally {
      if (old === undefined) delete process.env[key];
      else process.env[key] = old;
    }
  });
  it.each([':1:1@2-4', ':1:1@4-2', '@', '@1-2x', '@1-2@3-4', '@1-2,' + contract,
    ':2147483648:2147483648', ':9007199254740992:9007199254740992'])(
    'rejects unsafe or ambiguous settings %s', (suffix: string) => {
      expect(() => parseNftWhitelist(contract + suffix)).toThrow();
    },
  );
});
