/**
 * Review 4, U2 (W8): the configured operator fee recipient must be a usable
 * fee recipient (isUsableFeeRecipient of core/order-shape: a 0x address, not
 * the zero address). Before, a zero / malformed SERVICE_FEE_ADDRESS with a
 * fee rate silently switched the fee off; in production the API now refuses
 * to start, elsewhere it warns once.
 */
import {
  enforceServiceFeeRecipient,
  judgeServiceFeeRecipient,
  serviceFeeRecipientProblems,
} from './service-fee';

// @types/jest is not installed in this workspace; declare the globals used here.
declare const describe: any, it: any, expect: any, jest: any;

const GOOD = '0x00000000000000000000000000000000000000fe';
const ZERO = '0x0000000000000000000000000000000000000000';

describe('SERVICE_FEE_ADDRESS boot check (U2)', () => {
  it('no fee configured (empty address, rate unset / 0) is fine', () => {
    expect(serviceFeeRecipientProblems({ address: '', rate: '' })).toEqual([]);
    expect(serviceFeeRecipientProblems({ address: undefined, rate: '0' })).toEqual([]);
    expect(serviceFeeRecipientProblems({ address: GOOD, rate: '2.5' })).toEqual([]);
    expect(serviceFeeRecipientProblems({ address: GOOD.toUpperCase().replace('0X', '0x'), rate: '1' })).toEqual([]);
    // an address with no fee is harmless
    expect(serviceFeeRecipientProblems({ address: GOOD, rate: '0' })).toEqual([]);
  });

  it('the zero address or a malformed address is refused, with or without a rate', () => {
    for (const address of [ZERO, '0x0', 'abc', `${GOOD}00`, '0xzz00000000000000000000000000000000000000']) {
      for (const rate of ['2', '0']) {
        const problems = serviceFeeRecipientProblems({ address, rate });
        expect(problems).toHaveLength(1);
        expect(problems[0]).toMatch(/SERVICE_FEE_ADDRESS is not a usable fee recipient/);
      }
    }
  });

  it('a fee rate without an address is refused (the fee would be silently off)', () => {
    const problems = serviceFeeRecipientProblems({ address: '', rate: '2' });
    expect(problems).toEqual([expect.stringMatching(/SERVICE_FEE_RATE is 2 but SERVICE_FEE_ADDRESS is empty/)]);
  });

  it('production refuses, other modes warn, a clean config is ok', () => {
    expect(judgeServiceFeeRecipient('production', { address: ZERO, rate: '2' }).action).toBe('refuse');
    expect(judgeServiceFeeRecipient('development', { address: ZERO, rate: '2' }).action).toBe('warn');
    expect(judgeServiceFeeRecipient('test', { address: ZERO, rate: '2' }).action).toBe('warn');
    expect(judgeServiceFeeRecipient('production', { address: GOOD, rate: '2' }).action).toBe('ok');
    expect(judgeServiceFeeRecipient('production', { address: '', rate: '0' }).action).toBe('ok');
  });

  it('wired into configuration load (validateConfig): a production process with SERVICE_FEE_ADDRESS=0x0…0 does not start', () => {
    const { validateConfig } = require('@/configuration/configuration.module');
    // validateConfig writes the resolved secrets back to process.env
    const keys = ['JWT_SECRET', 'AUTH_COOKIE_SECRET', 'SSR_FORWARD_SECRET'];
    const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
    // (API_PUBLIC_URL: required in production since the W8 defaults of review 4)
    const secrets = {
      JWT_SECRET: 'x'.repeat(40),
      AUTH_COOKIE_SECRET: 'y'.repeat(40),
      API_PUBLIC_URL: 'https://api.example.com/api',
    };
    try {
      expect(() =>
        validateConfig({ ...secrets, NODE_ENV: 'production', SERVICE_FEE_ADDRESS: ZERO, SERVICE_FEE_RATE: '2' }),
      ).toThrow(/SERVICE_FEE_ADDRESS is not a usable fee recipient/);
      expect(() =>
        validateConfig({ ...secrets, NODE_ENV: 'production', SERVICE_FEE_ADDRESS: GOOD, SERVICE_FEE_RATE: '2' }),
      ).not.toThrow();
    } finally {
      for (const k of keys) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    }
  });

  it('enforce: throws in production with the variable name, never boots silently', () => {
    expect(() =>
      enforceServiceFeeRecipient({ NODE_ENV: 'production', SERVICE_FEE_ADDRESS: ZERO, SERVICE_FEE_RATE: '2' }),
    ).toThrow(/Refusing to start in production.*SERVICE_FEE_ADDRESS/);
    const warn = jest.fn();
    expect(() =>
      enforceServiceFeeRecipient({ NODE_ENV: 'development', SERVICE_FEE_ADDRESS: ZERO, SERVICE_FEE_RATE: '2' }, warn),
    ).not.toThrow();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(() =>
      enforceServiceFeeRecipient({ NODE_ENV: 'production', SERVICE_FEE_ADDRESS: GOOD, SERVICE_FEE_RATE: '2' }),
    ).not.toThrow();
  });
});
