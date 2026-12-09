/**
 * Review 4, U2 / B8 / U17, client side: the fee-recipient predicate and the
 * creator-fee rule of the shared order-shape.ts (byte-identical to the
 * server's, order-shape.test.ts) agree with viem's view of an address and
 * treat a zero / malformed recipient as a disabled fee.
 */
import { getAddress, isAddress, zeroAddress } from 'viem';
import { describe, expect, it } from 'vitest';
import { FeePercentError } from './fee-percent';
import { creatorFeeRule, deniedFeeRecipient, isUsableFeeRecipient } from './order-shape';

const CREATOR = getAddress(`0x${'c0'.repeat(20)}`);

describe('isUsableFeeRecipient (client)', () => {
  it.each([
    [CREATOR, true],
    [CREATOR.toLowerCase(), true],
    [zeroAddress, false],
    ['', false],
    ['0x1234', false],
    [undefined, false],
  ])('%s -> %s', (value, usable) => {
    expect(isUsableFeeRecipient(value)).toBe(usable);
  });

  it('every address viem accepts (non-strict) and is not zero is usable', () => {
    for (let i = 0; i < 200; i++) {
      const bytes = Array.from({ length: 20 }, () =>
        Math.floor(Math.random() * 256)
          .toString(16)
          .padStart(2, '0'),
      ).join('');
      const address = `0x${bytes}`;
      expect(isUsableFeeRecipient(address)).toBe(
        isAddress(address, { strict: false }) && address !== zeroAddress,
      );
    }
  });
});

describe('creatorFeeRule (client)', () => {
  it('a zero recipient is a disabled fee', () => {
    expect(
      creatorFeeRule({ isCreatorFee: true, creatorFee: '5', creatorFeeAddress: zeroAddress }),
    ).toBeNull();
  });
  it('a valid fee is canonical', () => {
    expect(
      creatorFeeRule({ isCreatorFee: true, creatorFee: '2.50', creatorFeeAddress: CREATOR }),
    ).toEqual({ recipient: CREATOR.toLowerCase(), percent: '2.5' });
  });
  it.each([['-1'], ['abc'], ['11'], ['2.555']])('%s fails closed', (creatorFee) => {
    expect(() =>
      creatorFeeRule({ isCreatorFee: true, creatorFee, creatorFeeAddress: CREATOR }),
    ).toThrow(FeePercentError);
  });
});

// Review 5, decision 49 (extends 40; orchestrator default, NOT yet confirmed
// by the product owner): the shared deny rule, client side.
describe('deniedFeeRecipient (client, decision 49)', () => {
  const SEAPORT = getAddress(`0x${'5e'.repeat(20)}`);
  const WETH = getAddress('0x4200000000000000000000000000000000000006');
  const USDC = getAddress(`0x${'05dc'.repeat(10)}`);
  const NFT = getAddress(`0x${'07'.repeat(20)}`);
  const deny = { exchanges: [SEAPORT], currencies: [WETH, USDC], collectionContract: NFT };
  const denied = (value: unknown) => deniedFeeRecipient(value, deny);

  it('denies the exchange, every currency contract and the collection contract (checksummed or not)', () => {
    expect(denied(SEAPORT)).toMatch(/exchange/);
    expect(denied(WETH.toLowerCase())).toMatch(/currency/);
    expect(denied(USDC)).toMatch(/currency/);
    expect(denied(NFT)).toMatch(/collection/);
  });

  it('does not deny a wallet', () => {
    expect(denied(CREATOR)).toBeNull();
  });
});
