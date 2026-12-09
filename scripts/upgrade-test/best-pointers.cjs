// Run by scripts/upgrade-test.sh (review 8, Z9) against the upgraded database
// after the API's start-up jobs are done, with the compiled server
// (UPGRADE_DIST) for the offerable definition (core/dao/offerable-order.ts).
//
// Z9: a legacy order repaired by the start-up signed item order repair had
// lost its asset_extra best-order pointer (the 30 s cron clears pointers to
// orders that are not offerable - an item without item_index - and nothing
// recomputed it once the repair wrote item_index). Now the repair calls
// OrderStateService.refreshDerived for every order it matched and marks the
// log row `derived_refreshed`.
//
// Prints, one per line:
//   unrefreshed <n>      matched repair rows whose recompute has not run
//   assets <n>           assets with an offerable repaired listing / offer
//   missing <n>          of those, assets whose best listing / offer pointer is NULL
//   pointer <asset> <listing|offer> <order id>   (each pointer of those assets)
// and exits 1 when `unrefreshed` or `missing` is not 0.
const path = require('path');
const { Sequelize, QueryTypes } = require('sequelize');

const dist = process.env.UPGRADE_DIST;
const { OFFERABLE_SO_SQL } = require(path.join(dist, 'core/dao/offerable-order.js'));

(async () => {
  const [database] = process.argv.slice(2);
  const sequelize = new Sequelize(database, 'lootex', 'lootexpassword', {
    host: '127.0.0.1',
    port: Number(process.env.UPGRADE_PG_PORT),
    dialect: 'postgres',
    logging: false,
    dialectOptions: { options: '-c standard_conforming_strings=on' },
  });
  const [{ n: unrefreshed }] = await sequelize.query(
    `SELECT count(*)::int AS n FROM order_signed_item_repair WHERE outcome = 'matched' AND NOT derived_refreshed`,
    { type: QueryTypes.SELECT },
  );
  const rows = await sequelize.query(
    `SELECT DISTINCT soa.asset_id AS "assetId", so.category,
            ae.best_listing_order_id AS listing, ae.best_offer_order_id AS offer
       FROM order_signed_item_repair r
       JOIN seaport_order so ON so.id = r.order_id
       JOIN seaport_order_asset soa ON soa.seaport_order_id = so.id AND soa.asset_id IS NOT NULL
       JOIN asset_extra ae ON ae.asset_id = soa.asset_id
      WHERE r.outcome = 'matched' AND ${OFFERABLE_SO_SQL}
      ORDER BY 1, 2`,
    { type: QueryTypes.SELECT },
  );
  const missing = rows.filter((r) => (r.category === 'listing' ? r.listing : r.offer) === null);
  console.log(`unrefreshed ${unrefreshed}`);
  console.log(`assets ${rows.length}`);
  console.log(`missing ${missing.length}`);
  for (const r of rows) {
    console.log(`pointer ${r.assetId} ${r.category} ${r.category === 'listing' ? r.listing : r.offer}`);
  }
  await sequelize.close();
  if (unrefreshed !== 0 || missing.length !== 0) process.exit(1);
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
