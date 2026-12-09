import { randomBytes } from 'crypto';
import { QueryTypes } from 'sequelize';
import { Sequelize } from 'sequelize-typescript';
import { ActiveChainConfig } from '@/common/utils/chain.config';
import { connectTestDb } from '@/test-support/db';
import { CollectionDao } from './collection-dao';

declare const describe: any, it: any, expect: any, beforeAll: any, afterAll: any;

/**
 * Review 5, decision 49 (orchestrator default, NOT yet confirmed by the
 * product owner): `PUT collections/:slug` refuses every currency contract of
 * the configured chain as the creator fee recipient, not only the wrapped
 * native token (a fee sent to a token contract is lost).
 */
describe('creator fee recipient deny-list: every currency contract (decision 49)', () => {
  let sequelize: Sequelize;
  const address = `0x${randomBytes(20).toString('hex')}`;

  const dao = () =>
    Object.assign(Object.create(CollectionDao.prototype), {
      sequelizeInstance: sequelize,
    }) as CollectionDao;

  beforeAll(async () => {
    sequelize = await connectTestDb();
    await sequelize.query(
      `INSERT INTO currency (address, name, symbol, decimals, is_native, is_wrapped, blockchain_id)
       SELECT convert_to(:address, 'utf8'), 'Review 5 test token', 'R5T', 6, false, false, b.id
         FROM blockchain b WHERE b.chain_id = :chainId LIMIT 1`,
      { replacements: { address, chainId: ActiveChainConfig.id }, type: QueryTypes.INSERT },
    );
  });

  afterAll(async () => {
    await sequelize.query(`DELETE FROM currency WHERE address = convert_to(:address, 'utf8')`, {
      replacements: { address },
    });
    await sequelize.close();
  });

  it('a non-wrapped currency contract of the chain is denied', async () => {
    const denied = await dao().forbiddenFeeRecipients('0x0721000000000000000000000000000000000721');
    expect(denied.has(address)).toBe(true);
  });

  it('the native currency (zero address) is not listed as a contract; the collection contract is', async () => {
    const denied = await dao().forbiddenFeeRecipients('0x0721000000000000000000000000000000000721');
    expect(denied.has('0x0000000000000000000000000000000000000000')).toBe(false);
    expect(denied.has('0x0721000000000000000000000000000000000721')).toBe(true);
  });
});
