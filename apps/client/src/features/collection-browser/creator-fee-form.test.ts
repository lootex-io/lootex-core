import { collectionUpdateBody } from '@/sdk/api/endpoints/collection';
import { zeroAddress } from 'viem';
import { describe, expect, it } from 'vitest';
import { creatorFeeForm, creatorFeeUpdate } from './creator-fee-form';

const recipient = '0x976EA74026E726554dB657fA54763abd0C3a0aa9';

describe('U2: the creator-fee dialog refuses a zero or invalid recipient', () => {
  it('the zero address is refused, fee on or off', () => {
    for (const isEnabled of [true, false]) {
      const form = creatorFeeForm({
        isEnabled,
        recipient: zeroAddress,
        percent: '5',
      });
      expect(form.isValid).toBe(false);
      expect(form.recipientError).toMatch(/not the zero address/);
    }
  });

  it('a malformed or wrong-checksum address is refused', () => {
    for (const bad of ['0x1234', 'abc', recipient.replace('EA7', 'ea7')]) {
      expect(
        creatorFeeForm({ isEnabled: true, recipient: bad, percent: '5' })
          .isValid,
      ).toBe(false);
    }
  });

  it('a fee above 0 that is on needs a recipient; off with none saves no recipient', () => {
    expect(
      creatorFeeForm({ isEnabled: true, recipient: '', percent: '5' }).isValid,
    ).toBe(false);
    expect(
      creatorFeeForm({ isEnabled: false, recipient: '', percent: '0' })
        .settings,
    ).toEqual({
      isCreatorFee: false,
      creatorFee: '0',
      creatorFeeAddress: null,
    });
  });

  it('the percentage: at most 2 decimals, 0 to the 10 % cap (decision c: more decimals is refused)', () => {
    expect(
      creatorFeeForm({ isEnabled: true, recipient, percent: '2.5' }).settings,
    ).toEqual({
      isCreatorFee: true,
      creatorFee: '2.5',
      creatorFeeAddress: recipient,
    });
    for (const percent of ['2.555', '10.01', '-1', '', '1e1']) {
      expect(
        creatorFeeForm({ isEnabled: true, recipient, percent }).percentError,
      ).toBeDefined();
    }
    expect(
      creatorFeeForm({ isEnabled: true, recipient, percent: '10' }).isValid,
    ).toBe(true);
  });
});

describe('V20: the creator-fee dialog sends the three fee fields only', () => {
  // what GET collections/:slug answers for a collection whose logo was stored
  // before S14 (http://): sent back, the PUT refuses it and the fee can not change
  const stored = {
    slug: 'soneium:0xabc',
    name: 'Old',
    description: 'kept by the server',
    logoImageUrl: 'http://legacy.example/logo.png',
    bannerImageUrl: 'http://legacy.example/banner.png',
    externalLinks: [{ name: 'x', url: 'http://legacy.example' }],
    isSensitive: false,
    isCreatorFee: false,
    creatorFee: '0',
    creatorFeeAddress: null,
  };
  const settings = creatorFeeForm({
    isEnabled: true,
    recipient,
    percent: '2.5',
  }).settings;

  it('the request body is the fee and nothing else (the slug is only the path)', () => {
    if (!settings) throw new Error('form refused valid settings');
    const update = creatorFeeUpdate(stored, settings);
    expect(update.slug).toBe(stored.slug);
    expect(collectionUpdateBody(update)).toEqual({
      isCreatorFee: true,
      creatorFee: 2.5,
      creatorFeeAddress: recipient,
    });
  });

  it('turning the fee off sends the three fields too', () => {
    const off = creatorFeeForm({
      isEnabled: false,
      recipient: '',
      percent: '0',
    }).settings;
    if (!off) throw new Error('form refused valid settings');
    expect(collectionUpdateBody(creatorFeeUpdate(stored, off))).toEqual({
      isCreatorFee: false,
      creatorFee: 0,
      creatorFeeAddress: null,
    });
  });
});

describe('decision 49: the creator fee is never sent to a contract that can not use it', () => {
  const weth = '0x4200000000000000000000000000000000000006';
  const seaport = '0x0000000000000068F116a894984e2DB1123eB395';
  const collectionContract = '0xfc8e7bda94874f6baa591dd70af0fda1fca201ab';
  const deny = { exchanges: [seaport], currencies: [weth], collectionContract };

  it('a currency contract, the exchange or the collection contract as recipient is refused', () => {
    for (const bad of [
      weth,
      seaport,
      '0xfc8E7Bda94874F6bAa591DD70AF0fdA1FCa201AB',
    ]) {
      const form = creatorFeeForm(
        { isEnabled: true, recipient: bad, percent: '5' },
        deny,
      );
      expect(form.isValid).toBe(false);
      expect(form.recipientError).toMatch(/a fee sent there is lost/);
    }
  });

  it('a wallet is accepted', () => {
    expect(
      creatorFeeForm({ isEnabled: true, recipient, percent: '5' }, deny)
        .isValid,
    ).toBe(true);
  });
});

describe('Z13 (review 8): a fee whose stored recipient is refused can be switched off', () => {
  const weth = '0x4200000000000000000000000000000000000006';
  const seaport = '0x0000000000000068F116a894984e2DB1123eB395';
  const deny = { exchanges: [seaport], currencies: [weth] };

  it('fee off (or 0) with the refused STORED recipient left in the field: valid, sent as stored', () => {
    for (const [isEnabled, percent] of [
      [false, '5'],
      [false, '0'],
      [true, '0'],
    ] as const) {
      const form = creatorFeeForm(
        { isEnabled, recipient: weth, percent, stored: weth.toLowerCase() },
        deny,
      );
      expect(form.isValid).toBe(true);
      expect(form.recipientError).toBeUndefined();
      expect(form.settings?.isCreatorFee).toBe(isEnabled);
      expect(form.settings?.creatorFeeAddress).toBe(weth);
    }
  });

  it('turning the fee on with the refused stored recipient is still refused', () => {
    const form = creatorFeeForm(
      { isEnabled: true, recipient: weth, percent: '5', stored: weth },
      deny,
    );
    expect(form.isValid).toBe(false);
    expect(form.recipientError).toMatch(/a fee sent there is lost/);
  });

  it('a DIFFERENT refused address typed while the fee is off is still refused', () => {
    const form = creatorFeeForm(
      { isEnabled: false, recipient: seaport, percent: '5', stored: weth },
      deny,
    );
    expect(form.isValid).toBe(false);
  });
});
