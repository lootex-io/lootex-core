/**
 * Orchestrator defaults of review 4 (NOT yet confirmed by the product owner),
 * W8:
 *  (1) production refuses to start without a parseable API_PUBLIC_URL;
 *  (2) SERVICE_FEE_ADDRESS must not be a marketplace contract: a configured
 *      Seaport address (CHAIN_SEAPORT_ADDRESS) or the chain's wrapped native
 *      token (currency table, is_wrapped, of the configured chain).
 *      Production refuses; other modes warn and the operator fee is off.
 */
import { validateConfig } from '@/configuration/configuration.module';
import { env } from '@/configuration/env';
import { apiPublicUrlProblems } from '@/configuration/cookie-site';
import {
  serviceFeeRecipientProblems,
} from '@/configuration/service-fee';
import {
  ServiceFeeRecipientBootCheck,
  marketplaceContractAddresses,
} from '@/configuration/marketplace-contracts';

// @types/jest is not installed in this workspace; declare the globals used here.
declare const describe: any, it: any, expect: any, jest: any, afterEach: any;

const SEAPORT = '0x00000000000000000000000000000000005ea901';
const SEAPORT_2 = '0x00000000000000000000000000000000005ea902';
const WRAPPED = '0x00000000000000000000000000000000000e7e01';
const GOOD = '0x00000000000000000000000000000000000000fe';
const SECRETS = { JWT_SECRET: 'x'.repeat(40), AUTH_COOKIE_SECRET: 'y'.repeat(40) };

const KEYS = [
  'JWT_SECRET', 'AUTH_COOKIE_SECRET', 'SSR_FORWARD_SECRET',
  'SERVICE_FEE_ADDRESS', 'CHAIN_SEAPORT_ADDRESS', 'NODE_ENV',
];
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

describe('(1) API_PUBLIC_URL in production', () => {
  it('problems: unset / not an http(s) URL in production; fine otherwise', () => {
    expect(apiPublicUrlProblems('production', undefined)).toHaveLength(1);
    expect(apiPublicUrlProblems('production', '')).toHaveLength(1);
    expect(apiPublicUrlProblems('production', 'api.example.com')).toHaveLength(1);
    expect(apiPublicUrlProblems('production', 'ftp://api.example.com')).toHaveLength(1);
    expect(apiPublicUrlProblems('production', 'https://api.example.com/api')).toEqual([]);
    expect(apiPublicUrlProblems('development', undefined)).toEqual([]);
    expect(apiPublicUrlProblems('test', 'garbage')).toEqual([]);
  });

  it('validateConfig refuses a production process without it', () => {
    expect(() => validateConfig({ ...SECRETS, NODE_ENV: 'production' })).toThrow(
      /Refusing to start in production.*API_PUBLIC_URL/,
    );
    expect(() =>
      validateConfig({ ...SECRETS, NODE_ENV: 'production', API_PUBLIC_URL: 'https://api.example.com/api' }),
    ).not.toThrow();
    expect(() => validateConfig({ ...SECRETS, NODE_ENV: 'development' })).not.toThrow();
  });
});

describe('(2) SERVICE_FEE_ADDRESS is not a marketplace contract', () => {
  it('a configured Seaport address is refused (any letter case, any entry of the list)', () => {
    const contracts = [SEAPORT, SEAPORT_2];
    for (const address of [SEAPORT, SEAPORT_2.toUpperCase().replace('0X', '0x')]) {
      const problems = serviceFeeRecipientProblems({ address, rate: '2' }, contracts);
      expect(problems).toEqual([expect.stringMatching(/SERVICE_FEE_ADDRESS is a marketplace contract/)]);
    }
    expect(serviceFeeRecipientProblems({ address: GOOD, rate: '2' }, contracts)).toEqual([]);
  });

  it('validateConfig: production refuses SERVICE_FEE_ADDRESS = CHAIN_SEAPORT_ADDRESS', () => {
    const base = { ...SECRETS, API_PUBLIC_URL: 'https://api.example.com/api', SERVICE_FEE_RATE: '2' };
    expect(() =>
      validateConfig({ ...base, NODE_ENV: 'production', CHAIN_SEAPORT_ADDRESS: `${GOOD},${SEAPORT}`, SERVICE_FEE_ADDRESS: SEAPORT }),
    ).toThrow(/marketplace contract/);
    expect(() =>
      validateConfig({ ...base, NODE_ENV: 'production', CHAIN_SEAPORT_ADDRESS: SEAPORT, SERVICE_FEE_ADDRESS: GOOD }),
    ).not.toThrow();
  });

  it('outside production the fee is off: env.serviceFeeAddress() is empty for a Seaport address', () => {
    process.env.CHAIN_SEAPORT_ADDRESS = SEAPORT;
    process.env.SERVICE_FEE_ADDRESS = SEAPORT.toUpperCase().replace('0X', '0x');
    expect(env.serviceFeeAddress()).toBe('');
    process.env.SERVICE_FEE_ADDRESS = GOOD;
    expect(env.serviceFeeAddress()).toBe(GOOD);
  });

  it('marketplaceContractAddresses(): the configured Seaport addresses, lower case', () => {
    expect(marketplaceContractAddresses(` ${SEAPORT.toUpperCase().replace('0X', '0x')} , ${SEAPORT_2}`)).toEqual([
      SEAPORT,
      SEAPORT_2,
    ]);
  });

  it('boot check against the wrapped native token (database): refuse in production, warn otherwise', async () => {
    const sequelize = { query: jest.fn().mockResolvedValue([{ address: WRAPPED.toUpperCase().replace('0X', '0x') }]) };
    process.env.SERVICE_FEE_ADDRESS = WRAPPED;
    process.env.SERVICE_FEE_RATE = '2';
    process.env.NODE_ENV = 'production';
    await expect(new ServiceFeeRecipientBootCheck(sequelize as any).onApplicationBootstrap()).rejects.toThrow(
      // review 5, decision 49: the wrapped token is one of the chain's currency contracts
      /Refusing to start in production.*currency contract/,
    );
    process.env.NODE_ENV = 'development';
    const check = new ServiceFeeRecipientBootCheck(sequelize as any);
    const warn = jest.fn();
    (check as any).logger = { warn };
    await check.onApplicationBootstrap();
    expect(warn).toHaveBeenCalledTimes(1);
    // a different recipient: no database answer matters
    process.env.NODE_ENV = 'production';
    process.env.SERVICE_FEE_ADDRESS = GOOD;
    await expect(new ServiceFeeRecipientBootCheck(sequelize as any).onApplicationBootstrap()).resolves.toBeUndefined();
  });
});

// Review 5, decision 49 (extends 40; orchestrator default, NOT yet confirmed
// by the product owner): not only the wrapped native token — every currency
// contract of the configured chain (`currency` table) is refused.
describe('decision 49: SERVICE_FEE_ADDRESS is not a currency contract of the chain', () => {
  const USDC = '0x00000000000000000000000000000000000005dc';
  // a database whose currency table has WETH (wrapped) and USDC (not wrapped)
  const db = {
    query: jest.fn(async (sql: string) =>
      /is_wrapped\s*=\s*true/.test(sql)
        ? [{ address: WRAPPED }]
        : [{ address: WRAPPED }, { address: USDC }],
    ),
  };

  it('production refuses a non-wrapped currency contract as the operator fee recipient', async () => {
    process.env.SERVICE_FEE_ADDRESS = USDC;
    process.env.SERVICE_FEE_RATE = '2';
    process.env.NODE_ENV = 'production';
    await expect(new ServiceFeeRecipientBootCheck(db as any).onApplicationBootstrap()).rejects.toThrow(
      /Refusing to start in production.*currency contract/,
    );
    process.env.SERVICE_FEE_ADDRESS = GOOD;
    await expect(new ServiceFeeRecipientBootCheck(db as any).onApplicationBootstrap()).resolves.toBeUndefined();
  });
});
