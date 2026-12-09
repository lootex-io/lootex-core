import { parseNftWhitelist } from './nft-whitelist';

declare const describe: any, it: any, expect: any;

describe('NFT whitelist', () => {
  it('parses addresses with and without token id ranges', () => {
    expect(
      parseNftWhitelist(' 0xAbC:0:39, 0xdef ,0xabc:100:199,, 0x123:x:y '),
    ).toEqual([
      {
        address: '0xabc',
        ranges: [
          { start: 0, end: 39 },
          { start: 100, end: 199 },
        ],
      },
      { address: '0xdef', ranges: [] },
      { address: '0x123', ranges: [] },
    ]);
    expect(parseNftWhitelist('')).toEqual([]);
    expect(parseNftWhitelist(undefined)).toEqual([]);
  });
});
