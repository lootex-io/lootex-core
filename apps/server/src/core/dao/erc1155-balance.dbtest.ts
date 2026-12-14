import { randomBytes, randomUUID } from 'crypto';
import { ActiveChainConfig } from '@/common/utils/chain.config';
import { AssetAsEthAccount } from '@/model/entities';
import { connectTestDb } from '@/test-support/db';
import { AssetDao } from './asset-dao';

declare const it: any, expect: any;

it('ERC-1155 keeps newer balances and zero observations across pollers and provider refreshes', async () => {
  const db = await connectTestDb();
  const dao: AssetDao = Object.assign(Object.create(AssetDao.prototype), {
    assetAsEthAccountRepository: AssetAsEthAccount,
  });
  const assetId = randomUUID();
  const contractId = randomUUID();
  const address = () => '0x' + randomBytes(20).toString('hex');
  const owner = address();
  const replacements = { assetId, contractId, contract: address(), chain: ActiveChainConfig.id };
  const write = (qty: string, block: number | null) =>
    dao.replaceErc1155Balance(assetId, owner, contractId, qty, block);
  const balance = async () => (await AssetAsEthAccount.findOne({ where: { assetId, ownerAddress: owner } }))?.quantity;
  try {
    await db.query(
      `INSERT INTO contract (id, address, blockchain_id, schema_name)
       SELECT :contractId, convert_to(:contract, 'UTF8'), id, 'ERC1155' FROM blockchain WHERE chain_id = :chain`,
      { replacements },
    );
    await db.query(`INSERT INTO asset (id, token_id, contract_id, chain_id)
                    VALUES (:assetId, '1', :contractId, :chain)`, { replacements });
    await write('7', 101);
    await write('2', 100);
    await write('0', 100);
    await write('0', null);
    expect(await balance()).toBe('7');
    await write('0', 102);
    await write('7', 101);
    await write('9', null);
    expect(await balance()).toBeUndefined();
    await Promise.all([write('0', 103), write('9', 105), write('2', 104)]);
    expect(await balance()).toBe('9');
    await dao.replaceErc1155Balance(assetId, address(), contractId, '3', 90);
    expect(await AssetAsEthAccount.count({ where: { assetId } })).toBe(2);
  } finally {
    await db.query('DELETE FROM asset_as_eth_account WHERE asset_id = :assetId', { replacements });
    await db.query('DELETE FROM asset WHERE id = :assetId', { replacements });
    await db.query('DELETE FROM contract WHERE id = :contractId', { replacements });
    await db.close();
  }
});
