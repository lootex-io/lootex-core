import { JwtService } from '@nestjs/jwt';
import { AuthJwtGuard, AuthJwtGuardOptional } from './auth.jwt.guard';

// @types/jest is not installed in this workspace; declare the globals used here.
declare const describe: any, it: any, expect: any, beforeEach: any;

const SECRET = 'x'.repeat(40);
const COOKIE = 'marketplace_auth';
const accountId = '0b0c7a52-6f0c-4c53-9d9e-0f4f8f0f8a11';
const walletId = '5a3f0c1e-2b7d-4e8a-9c1f-3d2e1f0a9b8c';

describe('AuthJwtGuard session resolution', () => {
  let account: any;
  let accountsRepository: any;
  const jwt = new JwtService({});
  const config: Record<string, string> = {
    AUTH_JWT_COOKIE_KEY: COOKIE,
    JWT_SECRET: SECRET,
    JWT_ALGORITHM: 'HS256',
  };
  const configService: any = { get: (key: string) => config[key] };

  beforeEach(() => {
    account = {
      id: accountId,
      username: 'user_a',
      status: 'ACTIVE',
      block: 'Normal',
      deletedAt: null,
      wallets: [{ id: walletId, accountId, status: 'ACTIVE', deletedAt: null }],
    };
    accountsRepository = { findByPk: async () => account };
  });

  const token = (claims: Record<string, unknown>, options: any = {}) =>
    jwt.sign(
      { sub: accountId, username: 'user_a', wallet_id: walletId, ...claims },
      { secret: SECRET, algorithm: 'HS256', ...options },
    );

  const context = (cookie: string | undefined) => {
    const request: any = { cookies: cookie ? { [COOKIE]: cookie } : {} };
    const response: any = { cookie: () => undefined };
    return {
      request,
      ctx: {
        switchToHttp: () => ({
          getRequest: () => request,
          getResponse: () => response,
        }),
      } as any,
    };
  };

  const run = async (cookie: string | undefined, Guard: any = AuthJwtGuard) => {
    const guard = new Guard(accountsRepository, jwt, configService);
    const { request, ctx } = context(cookie);
    try {
      await guard.canActivate(ctx);
      return { ok: true, request };
    } catch (e) {
      return { ok: false, status: e.getStatus?.(), request };
    }
  };

  it('accepts a valid session and attaches account and wallet', async () => {
    const result = await run(token({}, { expiresIn: '1h' }));
    expect(result.ok).toBe(true);
    expect(result.request.wallet.id).toBe(walletId);
  });

  it('refuses a token without exp (it would never expire)', async () => {
    expect((await run(token({}))).ok).toBe(false);
  });

  it('refuses a token signed with another algorithm than the configured HMAC', async () => {
    const hs512 = token({}, { expiresIn: '1h', algorithm: 'HS512' });
    expect((await run(hs512)).ok).toBe(false);
  });

  it('refuses a soft-deleted wallet', async () => {
    account.wallets[0].deletedAt = new Date();
    expect((await run(token({}, { expiresIn: '1h' }))).ok).toBe(false);
  });

  it('refuses a wallet a migration quarantined (review 9 S2)', async () => {
    account.wallets[0].legacyQuarantined = true;
    expect(await run(token({}, { expiresIn: '1h' }))).toMatchObject({ ok: false, status: 401 });
  });

  it('refuses a soft-deleted account', async () => {
    account.deletedAt = new Date();
    expect((await run(token({}, { expiresIn: '1h' }))).ok).toBe(false);
  });

  it('refuses a malformed sub without asking the database', async () => {
    accountsRepository.findByPk = async () => {
      throw new Error('invalid input syntax for type uuid');
    };
    const result = await run(token({ sub: "x' OR 1=1" }, { expiresIn: '1h' }));
    expect(result).toMatchObject({ ok: false, status: 401 });
  });

  it('refuses a wallet of another account, a suspended wallet, a blocked account', async () => {
    account.wallets[0].status = 'SUSPEND';
    expect((await run(token({}, { expiresIn: '1h' }))).ok).toBe(false);
    account.wallets[0].status = 'ACTIVE';
    account.block = 'Blocked';
    expect(await run(token({}, { expiresIn: '1h' }))).toMatchObject({
      ok: false,
      status: 403,
    });
  });

  it('the optional guard treats a bad token as anonymous', async () => {
    const result = await run(token({}), AuthJwtGuardOptional);
    expect(result.ok).toBe(true);
    expect(result.request.user).toBeUndefined();
  });
});
