// Run by scripts/upgrade-test.sh (review 6, X7) against an upgraded database,
// with the compiled server (UPGRADE_DIST): the hash invariant "for every
// order row not in a closed state, the order parameters reconstructed from
// storage hash (EIP-712, Seaport 1.6) to the stored order hash".
//
//   node order-hashes.cjs <database> check    the invariant only (read-only)
//   node order-hashes.cjs <database> repair   first the server's start-up
//       signed item order repair (core/order-shape/signed-order-repair.ts),
//       write half only (item_index + order_signed_item_repair; no status
//       change: this database has no server), then the invariant
//
// Prints `repair <json>` (repair mode), one `failing <id> <outcome> <detail>`
// per open order that does not reconstruct, and `open <n> failing <m>`.
const path = require('path');
const { Sequelize } = require('sequelize');

const dist = process.env.UPGRADE_DIST;
const { SignedOrderRepair } = require(path.join(dist, 'core/order-shape/signed-order-repair.js'));

(async () => {
  const [database, mode] = process.argv.slice(2);
  const sequelize = new Sequelize(database, 'lootex', 'lootexpassword', {
    host: '127.0.0.1',
    port: Number(process.env.UPGRADE_PG_PORT),
    dialect: 'postgres',
    logging: false,
    dialectOptions: { options: '-c standard_conforming_strings=on' },
  });
  const repair = new SignedOrderRepair({
    sequelize,
    invalidate: async () => {
      throw new Error('order-hashes.cjs never changes an order state');
    },
  });
  if (mode === 'repair') {
    const report = await repair.repair({ maxShare: 1, invalidateUnrecoverable: false });
    console.log(`repair ${JSON.stringify(report)}`);
  } else if (mode !== 'check') {
    throw new Error(`mode: check | repair, not ${mode}`);
  }
  const check = await repair.check({ mode: 'dry-run', maxShare: 1 });
  for (const f of check.failing) console.log(`failing ${f.id} ${f.outcome} ${f.detail}`);
  console.log(`open ${check.open} failing ${check.failing.length}`);
  await sequelize.close();
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
