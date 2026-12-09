// Run by scripts/upgrade-test.sh (review 5, V10) against the upgraded
// database, with the compiled server's entities (UPGRADE_DIST, alias-register):
// loads every row a migration quarantined as a duplicate (a row that keeps a
// non-canonical spelling of an address another row holds), changes nothing
// but updated_at and saves it (twice, and once without validation) -- what
// any service that touches such a row does. The address hooks must not "canonicalise" the untouched address into
// the unique key the row lost (a unique violation = an HTTP 500 for whoever
// triggered the save), and the flag must stay set.
// Prints one `ok <table> <id>` or `FAIL <table> <id>: <reason>` per row; exit 1 on any FAIL.
const path = require('path');
const { Sequelize } = require('sequelize-typescript');

const dist = process.env.UPGRADE_DIST;
const { entities } = require(path.join(dist, 'model/entities/index.js'));

const MODELS = { contract: 'Contract', collections: 'Collection', user_wallets: 'Wallet', currency: 'Currency' };

(async () => {
  const sequelize = new Sequelize({
    dialect: 'postgres',
    host: '127.0.0.1',
    port: Number(process.env.UPGRADE_PG_PORT),
    database: 'dex-mainnet',
    username: 'lootex',
    password: 'lootexpassword',
    logging: false,
    models: entities,
  });
  let failed = 0;
  const [rows] = await sequelize.query(
    `SELECT DISTINCT table_name, row_id FROM migration_quarantine
      WHERE action = 'quarantined' AND reason LIKE 'same address as%' AND table_name IN (:tables)
      ORDER BY 1, 2`,
    { replacements: { tables: Object.keys(MODELS) } },
  );
  if (rows.length === 0) {
    console.log('FAIL no quarantined duplicate rows to try');
    process.exit(1);
  }
  for (const { table_name: table, row_id: id } of rows) {
    const model = entities.find((m) => m.name === MODELS[table]);
    const attribute = { contract: 'address', currency: 'address', collections: 'contractAddress', user_wallets: 'address' }[table];
    try {
      // review 9 S2: Wallet's default scope hides a quarantined row from every
      // reader of the application; this check loads it on purpose
      const instance = await (model.name === 'Wallet' ? model.unscoped() : model).findByPk(id);
      if (!instance) throw new Error('row not found');
      const before = String(instance.getDataValue(attribute));
      // three ways a service saves a row it loaded: save(), the same instance
      // saved again (save() leaves a hook-changed attribute marked changed),
      // and save without validation (only beforeSave runs, and what it changes
      // is written)
      for (const options of [{}, {}, { validate: false }]) {
        instance.set('updatedAt', new Date());
        instance.changed('updatedAt', true);
        await instance.save(options);
      }
      const [[after]] = await sequelize.query(
        `SELECT ${table === 'collections' ? 'contract_address' : table === 'user_wallets' ? 'address' : "convert_from(address, 'UTF8')"} AS address,
                legacy_quarantined FROM ${table} WHERE id = :id`,
        { replacements: { id } },
      );
      if (after.address !== before) throw new Error(`address changed ${before} -> ${after.address}`);
      if (after.legacy_quarantined !== true) throw new Error('legacy_quarantined cleared');
      console.log(`ok ${table} ${id}`);
    } catch (error) {
      failed += 1;
      console.log(`FAIL ${table} ${id}: ${error.message}`);
    }
  }
  await sequelize.close();
  process.exit(failed ? 1 : 0);
})().catch((error) => {
  console.log(`FAIL ${error.stack}`);
  process.exit(1);
});
