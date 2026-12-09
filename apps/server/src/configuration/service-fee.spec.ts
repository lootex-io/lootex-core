/**
 * W5-H2: SERVICE_FEE_RATE goes through the one fee-percent parser. A value
 * the order-shape check could never accept ("2.555", "1e-1") stops the API at
 * start instead of refusing every order; a valid one is served canonically.
 */
// @types/jest is not installed in this workspace; declare the globals used here.
export {}; // a module, so the declarations below stay local
declare const describe: any, it: any, expect: any, jest: any, afterEach: any;

const ADDRESS = '0x00000000000000000000000000000000000000fe';
const saved = {
  rate: process.env.SERVICE_FEE_RATE,
  address: process.env.SERVICE_FEE_ADDRESS,
};

/** constants.ts evaluated afresh with these settings */
const load = (rate: string | undefined, address = ADDRESS) => {
  if (rate === undefined) delete process.env.SERVICE_FEE_RATE;
  else process.env.SERVICE_FEE_RATE = rate;
  process.env.SERVICE_FEE_ADDRESS = address;
  let constants: { SERVICE_FEE_RATE: number } | undefined;
  jest.isolateModules(() => {
    constants = require('@/common/utils/constants');
  });
  return constants as { SERVICE_FEE_RATE: number };
};

describe('SERVICE_FEE_RATE (W5-H2)', () => {
  afterEach(() => {
    for (const [key, value] of [
      ['SERVICE_FEE_RATE', saved.rate],
      ['SERVICE_FEE_ADDRESS', saved.address],
    ] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it('refuses at start what the shape check cannot accept', () => {
    for (const bad of ['2.555', '1e-1', '-0', 'abc', '101', '0x10']) {
      expect(() => load(bad)).toThrow();
    }
  });

  it('serves a valid rate canonically and treats unset / 0 / 100 / no address as no fee', () => {
    expect(load('2.5').SERVICE_FEE_RATE).toBe(2.5);
    expect(load('2.50').SERVICE_FEE_RATE).toBe(2.5);
    expect(load(' 1 ').SERVICE_FEE_RATE).toBe(1);
    expect(load(undefined).SERVICE_FEE_RATE).toBe(0);
    expect(load('').SERVICE_FEE_RATE).toBe(0);
    expect(load('0').SERVICE_FEE_RATE).toBe(0);
    expect(load('100').SERVICE_FEE_RATE).toBe(0);
    expect(load('2.5', '').SERVICE_FEE_RATE).toBe(0);
    expect(load('2.5', '0x0000000000000000000000000000000000000000').SERVICE_FEE_RATE).toBe(0);
  });
});
