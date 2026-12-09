import { ActiveChainConfig } from '@/common/utils/chain.config';
import { addressIsSql, byteaTextSql } from './castable';
import { OFFERABLE_SO_SQL } from './offerable-order';

/**
 * THE collection floor (decision 8, and the product owner's answer of
 * 2026-12-08 on the floor currency): the lowest per-unit price of a listing
 * of the collection that
 *   - is `active` and not past its end time (decision 8),
 *   - is not marked shape-failing (T17),
 *   - is paid only in the chain's native currency or its wrapped token: ETH
 *     and WETH count as the same unit; a listing with any other payment item
 *     (an ERC-20 such as USDC) takes no part in the floor.
 * Tie: earlier end time, then the older order, then the id.
 *
 * Every collection floor is computed from here: the floor endpoint, the
 * collection page / statistics, explore (through
 * AssetExtraDao.findCollectionBestListingId / OrderDao.getCollectionBestListing)
 * and the trading data jobs (COLLECTIONS_FLOOR_SQL).
 *
 * Which tokens are the native / wrapped currency is read from the `currency`
 * table of the configured chain (`is_native` / `is_wrapped` of the blockchain
 * whose chain_id is ActiveChainConfig.id), never an address literal. Native
 * currency is item type 0; the wrapped token is an item type 1 whose token is
 * a currency with `is_wrapped`.
 *
 * Addresses are compared as stored bytes (core/dao/castable.ts, review 6
 * X8): a stored address is canonical (CHECK of migration 202612080043), so
 * byte equality is address equality, never raises on a quarantined row that
 * is not UTF-8 (convert_from did) and uses the token index.
 *
 * Aliases: `seaport_order so`, `seaport_order_asset soa` (the NFT item).
 * Replacements: `floorReplacements()` (`:floorChainId`; `:now` is no longer read: the end time is compared with the database clock in OFFERABLE_SO_SQL).
 */

/** the NFT item's token is `:contractAddress` (castable.ts: never raises, uses the index) */
const TOKEN_IS_CONTRACT_SQL = addressIsSql('soa.token', ':contractAddress');
/** the NFT item's token as text (castable.ts: never raises) */
const TOKEN_TEXT_SQL = byteaTextSql('soa.token');

/** a listing paid only in the native currency / its wrapped token */
export const FLOOR_CURRENCY_SQL = `NOT EXISTS (
      SELECT 1
        FROM seaport_order_asset pay
       WHERE pay.seaport_order_id = so.id
         AND pay.side = 1
         AND pay.item_type = 1
         AND pay.token NOT IN (
           SELECT c.address
             FROM currency c
             JOIN blockchain b ON b.id = c.blockchain_id
            WHERE b.chain_id = :floorChainId
              AND c.is_wrapped = true
              AND c.deleted_at IS NULL
         )
    )`;

/** the conditions a listing must meet to set the floor (soa = its NFT item) */
export const FLOOR_LISTING_WHERE = `soa.side = 0 AND soa.item_type IN (2, 3)
  AND so.category = 'listing' AND ${OFFERABLE_SO_SQL}
  AND ${FLOOR_CURRENCY_SQL}`;

/** cheapest first; tie: earlier end time, older order, id (decision 8) */
export const FLOOR_LISTING_ORDER = `so.per_price ASC NULLS LAST, so.end_time ASC, so.created_at ASC, so.id ASC`;

/**
 * The floor listing of ONE collection: `{ id, perPrice }` or no row.
 * Replacements: floorReplacements() plus `:chainId` and `:contractAddress`
 * (lower-case).
 */
export const COLLECTION_FLOOR_SQL = `SELECT so.id, so.per_price AS "perPrice"
    FROM seaport_order so
    JOIN seaport_order_asset soa ON soa.seaport_order_id = so.id
   WHERE so.chain_id = :chainId
     AND ${TOKEN_IS_CONTRACT_SQL}
     AND ${FLOOR_LISTING_WHERE}
   ORDER BY ${FLOOR_LISTING_ORDER}
   LIMIT 1`;

/**
 * The floor of EVERY collection of the configured chain with a floor listing:
 * rows `{ chain_id, contract_address (lower-case), floor_price }`.
 * Replacements: floorReplacements().
 */
export const COLLECTIONS_FLOOR_SQL = `SELECT so.chain_id,
         ${TOKEN_TEXT_SQL} AS contract_address,
         MIN(so.per_price) AS floor_price
    FROM seaport_order so
    JOIN seaport_order_asset soa ON soa.seaport_order_id = so.id
   WHERE so.chain_id = :floorChainId
     AND ${FLOOR_LISTING_WHERE}
   GROUP BY so.chain_id, soa.token`;

/**
 * COLLECTION_FLOOR_SQL / COLLECTIONS_FLOOR_SQL through a call: the static
 * GET-write check (test-support/handler-writes.ts) reads the SQL text of a
 * local call's return, but not yet of an imported constant.
 */
export const collectionFloorSql = (): string => COLLECTION_FLOOR_SQL;
export const collectionsFloorSql = (): string => COLLECTIONS_FLOOR_SQL;

/** the replacements every floor statement needs (now = seconds) */
export const floorReplacements = (nowMs = Date.now()) => ({
  floorChainId: ActiveChainConfig.id,
  now: Math.floor(nowMs / 1000),
});
