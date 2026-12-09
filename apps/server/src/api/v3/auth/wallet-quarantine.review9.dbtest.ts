import { randomBytes, randomUUID } from 'crypto';
import { QueryTypes } from 'sequelize';
import { Sequelize } from 'sequelize-typescript';
import { JwtService } from '@nestjs/jwt';
import { Account, SeaportOrder, Wallet } from '@/model/entities';
import { ACTIVE_USER_WALLETS_SQL } from '@/model/entities/wallet.entity';
import { CollectionDao } from '@/core/dao/collection-dao';
import { connectTestDb, deleteOrders, findUnusedAsset, insertListing } from '@/test-support/db';
import { OrderService } from '../order/order.service';
import { WalletService } from '../wallet/wallet.service';
import { AuthJwtGuard } from './auth.jwt.guard';

declare const describe: any, it: any, expect: any, beforeAll: any, afterAll: any;

// Review 9, S2: migration 202612080043 kept the earliest wallet row of an
// address (account A) and flagged the later duplicates (another spelling of
// the same address, account B) `legacy_quarantined`. A quarantined row is,
// as an address, A's: it gives B no rights and no identity anywhere.

const hex40 = () => randomBytes(20).toString('hex');
const SECRET = 'review9-s2-test-secret';
const COOKIE = 'review9_s2_jwt';

describe('review 9 S2: a quarantined wallet row confers no rights (Postgres)', () => {
  let sequelize: Sequelize;
  const tag = randomBytes(4).toString('hex');
  const body = hex40();
  // A's address (canonical) and B's quarantined spelling of it
  const addrA = `0x${body}`;
  const addrAUpper = `0x${body.toUpperCase()}`;
  // Q: an account whose only wallet is quarantined (a third spelling)
  const addrAMixed = `0x${body.slice(0, 20).toUpperCase()}${body.slice(20)}`;
  const addrB = `0x${hex40()}`;
  let accountA: Account;
  let accountB: Account;
  let accountQ: Account;
  let walletA: Wallet;
  let walletB: Wallet;
  let quarantinedB: string;
  let quarantinedQ: string;
  const orders: string[] = [];
  let orderA: SeaportOrder;
  const jwt = new JwtService({});

  const insertQuarantined = async (accountId: string, address: string) =>
    sequelize.transaction(async (transaction) => {
      await sequelize.query(`SET LOCAL lootex.migration = 'on'`, { transaction });
      const [row] = (await sequelize.query(
        `INSERT INTO user_wallets (account_id, transport, provider, chain_family, address, legacy_quarantined)
         VALUES (:accountId, 'Injected', 'METAMASK_INJECTED', 'ETH', :address, true) RETURNING id`,
        { replacements: { accountId, address }, type: QueryTypes.SELECT, transaction },
      )) as { id: string }[];
      return row.id;
    });

  const session = async (account: Account, walletId: string) => {
    const token = await jwt.signAsync(
      { sub: account.id, username: account.username, avatarUrl: null, wallet_id: walletId },
      { secret: SECRET, algorithm: 'HS256', expiresIn: 600 },
    );
    const config = { get: (key: string) => ({ AUTH_JWT_COOKIE_KEY: COOKIE, JWT_SECRET: SECRET, JWT_ALGORITHM: 'HS256' })[key] };
    const guard = new AuthJwtGuard(Account, jwt, config as any);
    return (guard as any).resolveJwtSession({ cookies: { [COOKIE]: token } });
  };

  beforeAll(async () => {
    sequelize = await connectTestDb();
    accountA = await Account.create({ username: `s2a_${tag}` } as any);
    accountB = await Account.create({ username: `s2b_${tag}` } as any);
    accountQ = await Account.create({ username: `s2q_${tag}` } as any);
    const wallet = (accountId: string, address: string) =>
      Wallet.create({
        accountId,
        transport: 'Injected',
        provider: 'METAMASK_INJECTED',
        chainFamily: 'ETH',
        address,
        isMainWallet: true,
      } as any);
    walletA = await wallet(accountA.id, addrA);
    walletB = await wallet(accountB.id, addrB);
    quarantinedB = await insertQuarantined(accountB.id, addrAUpper);
    quarantinedQ = await insertQuarantined(accountQ.id, addrAMixed);
    // an open listing of A's address
    orderA = await insertListing(await findUnusedAsset(sequelize));
    orders.push(orderA.id);
    await sequelize.query(`UPDATE seaport_order SET offerer = convert_to(:addrA, 'utf8') WHERE id = :id`, {
      replacements: { addrA, id: orderA.id },
    });
  });

  afterAll(async () => {
    await deleteOrders(sequelize, orders);
    const ids = [accountA, accountB, accountQ].filter(Boolean).map((a) => a.id);
    await sequelize.query(`DELETE FROM user_wallets WHERE account_id IN (:ids)`, { replacements: { ids } });
    await sequelize.query(`DELETE FROM user_accounts WHERE id IN (:ids)`, { replacements: { ids } });
    await sequelize.close();
  });

  it('B cannot disable A\'s open orders (OrderService.disableOrder)', async () => {
    const asked: string[] = [];
    const service = Object.assign(Object.create(OrderService.prototype), {
      walletRepository: Wallet,
      seaportOrderRepository: SeaportOrder,
      orderStateService: {
        disable: async (ids: string[]) => {
          asked.push(...ids);
          return [];
        },
      },
    });
    await service.disableOrder(accountB.id, { ids: [orderA.id] });
    await service.disableOrder(accountB.id, {});
    expect(asked).not.toContain(orderA.id);
    // control: A's own request reaches the order
    await service.disableOrder(accountA.id, { ids: [orderA.id] });
    expect(asked).toEqual([orderA.id]);
  });

  it('the JWT session check rejects a token naming B\'s quarantined wallet', async () => {
    expect((await session(accountB, quarantinedB)).kind).toBe('denied');
    expect((await session(accountQ, quarantinedQ)).kind).toBe('denied');
    // control: B's ordinary wallet is a session, and it carries only that wallet
    const ok = await session(accountB, walletB.id);
    expect(ok.kind).toBe('ok');
    expect(ok.user.wallets.map((w: Wallet) => w.id)).toEqual([walletB.id]);
  });

  it('a wallet lookup by address (sign-in, account by address) never yields B', async () => {
    // auth.service handleSignInEth: findOne({ where: { address } }) with the lowercase address
    expect((await Wallet.findOne({ where: { address: addrA } }))?.accountId).toBe(accountA.id);
    // any spelling of the address
    const rows = await Wallet.findAll({ where: { address: [addrA, addrAUpper, addrAMixed] } });
    expect(rows.map((w) => w.accountId)).toEqual([accountA.id]);
    expect(await Wallet.findByPk(quarantinedB)).toBeNull();
  });

  it('collection-owner checks and the account\'s wallet list do not count it', async () => {
    const dao = Object.assign(Object.create(CollectionDao.prototype), {
      walletRepository: Wallet,
      readContractOwner: async () => addrA,
    });
    expect(await dao.isAccountContractOwner(accountB.id, `0x${hex40()}`)).toBe(false);
    expect(await dao.isAccountContractOwner(accountA.id, `0x${hex40()}`)).toBe(true);
    expect(await dao.getContractOwnerAccountId(addrAUpper).catch(() => 'no master wallet')).not.toBe(accountB.id);

    const wallets = new WalletService(Wallet, Account);
    expect((await wallets.getWalletsByUsername(accountB.username)).map((w) => w.id)).toEqual([walletB.id]);
  });

  it('an Account include of Wallet (received / made offers, profile) leaves it out; required: false keeps the account', async () => {
    const withWallets = await Account.findOne({
      where: { id: accountB.id },
      include: { attributes: ['id', 'address'], model: Wallet, required: false },
    });
    expect(withWallets.wallets.map((w) => w.id)).toEqual([walletB.id]);
    // Q has no wallet left: the account is still found (an outer join)
    const q = await Account.findOne({
      where: { id: accountQ.id },
      include: { attributes: ['id'], model: Wallet, required: false },
    });
    expect(q?.id).toBe(accountQ.id);
    expect(q.wallets).toEqual([]);
    // why the guard wants `required:` on every include of Wallet: Sequelize 6
    // injects the default scope's where into the include and then defaults
    // `required` to !!where, so a bare include is an inner join
    const bare = await Account.findOne({
      where: { id: accountQ.id },
      include: { attributes: ['id'], model: Wallet } as any,
    });
    expect(bare).toBeNull();
  });

  it('raw SQL through ACTIVE_USER_WALLETS_SQL (explore: assets by username) leaves it out', async () => {
    const rows = (await sequelize.query(
      `SELECT uw.id FROM ${ACTIVE_USER_WALLETS_SQL} uw WHERE uw.account_id IN (:ids) ORDER BY uw.id`,
      { replacements: { ids: [accountB.id, accountQ.id] }, type: QueryTypes.SELECT },
    )) as { id: string }[];
    expect(rows.map((r) => r.id)).toEqual([walletB.id]);
  });
});
