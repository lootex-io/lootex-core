/**
 * Review 3 (account / wallet services, unreviewed before): an unknown
 * username or asset was a TypeError (`toJSON` / `.id` of null), i.e. a 500,
 * and `GET accounts/list/by-asset` without its three parameters answered
 * undefined, which the controller destructured into a 500.
 */
import { HttpException } from '@nestjs/common';
import { AccountService } from './account.service';

const serviceWith = (collaborators: Record<string, unknown>): AccountService =>
  Object.assign(Object.create(AccountService.prototype), {
    logger: { debug: jest.fn(), error: jest.fn(), warn: jest.fn() },
    ...collaborators,
  });

describe('AccountService on unknown input (review 3)', () => {
  it('an unknown username is a 4xx, not a 500', async () => {
    const service = serviceWith({
      accountRepository: { findOne: jest.fn(async () => null) },
    });
    expect(await service.getAccountByUsername('nobody')).toBeNull();
    const error = await service.getProfile('nobody').catch((e) => e);
    expect(error).toBeInstanceOf(HttpException);
    expect((error as HttpException).getStatus()).toBe(400);
  });

  it('owners of an unknown asset: none', async () => {
    const findAndCountAll = jest.fn();
    const service = serviceWith({
      assetRepository: { findOne: jest.fn(async () => null) },
      assetAsEthAccountRepository: { findAndCountAll },
    });
    expect(
      await service.getOwners({
        chainId: '1868',
        contractAddress: '0x00000000000000000000000000000000000000cc',
        tokenId: '1',
        page: 1,
        limit: 10,
      } as any),
    ).toEqual({ accounts: [], count: 0 });
    expect(findAndCountAll).not.toHaveBeenCalled();
  });

  it('owners without chainId / contractAddress / tokenId: a 400', async () => {
    const service = serviceWith({});
    for (const query of [{}, { chainId: '1868' }, { chainId: '1868', tokenId: '1' }]) {
      const error = await service.getOwners(query as any).catch((e) => e);
      expect(error).toBeInstanceOf(HttpException);
      expect((error as HttpException).getStatus()).toBe(400);
    }
  });
});

describe('AccountService: a lookup without a username or wallet finds nobody (fourth review U12)', () => {
  // `GET accounts?foo=1`: the DTO carried `foo`, so `_.isEmpty(query)` was
  // false, the where clause was empty and findOne answered the first account
  const anyAccount = { toJSON: () => ({ username: 'first-in-table' }) };

  it('getUserInfo without username / walletAddress is a 400 and reads nothing', async () => {
    const findOne = jest.fn(async () => anyAccount);
    const service = serviceWith({ accountRepository: { findOne } });
    for (const query of [{ foo: '1' }, { username: '' }, { walletAddress: '' }, { username: ['a'] }, {}]) {
      const error = await service.getUserInfo(query as any).catch((e) => e);
      expect(error).toBeInstanceOf(HttpException);
      expect((error as HttpException).getStatus()).toBe(400);
    }
    expect(findOne).not.toHaveBeenCalled();
  });

  it('getSimpleAccountByQuery without username / walletAddress is null and reads nothing', async () => {
    const findOne = jest.fn(async () => anyAccount);
    const service = serviceWith({ accountRepository: { findOne } });
    expect(await service.getSimpleAccountByQuery({ walletAddress: undefined })).toBeNull();
    expect(await service.getSimpleAccountByQuery({ username: '' })).toBeNull();
    expect(findOne).not.toHaveBeenCalled();
  });

  it('getUserInfo by username still looks the account up', async () => {
    const findOne = jest.fn(async () => anyAccount);
    const service = serviceWith({ accountRepository: { findOne } });
    expect(await service.getUserInfo({ username: 'alice' })).toEqual({ username: 'first-in-table' });
    expect(findOne).toHaveBeenCalledWith(
      expect.objectContaining({ where: { username: 'alice' } }),
    );
  });
});
