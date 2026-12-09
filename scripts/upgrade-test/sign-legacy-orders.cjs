// Run by scripts/upgrade-test.sh (review 6, X7) on the BASELINE database
// right after seeding: gives every seeded order the order hash its maker
// signed, so that the hash invariant can be checked after the upgrade
// ("for every order row not in a closed state, the order parameters
// reconstructed from storage hash to the stored order hash").
//
// Independent of the server code under test: the hash is ethers'
// EIP-712 struct hash of Seaport 1.6 OrderComponents, over the values AS
// THE HEAD-ERA CLIENT SIGNED THEM -- the consideration in the client's
// sortConsiderations order (apps/client/src/sdk/marketplace/helpers/seaport/
// format-order-params.ts: itemType desc, amount desc, recipient ascending as
// the strings it had, i.e. case-sensitive), every number the value its
// spelling means (what 202612080042 normalises it to). An order with a value
// no maker could have signed (a sign, a fraction, >= 2^256, a NUL byte, a junk
// address) keeps its placeholder hash: the migrations quarantine it.
// Orders of the test key's address are also SIGNED (EIP-712, Seaport 1.6,
// the order's exchange_address and chain): their signature is genuine.
//
//   node sign-legacy-orders.cjs <database> [keep-placeholder-order-id ...]
//
// Prints `signed <id> <hash>` / `kept <id>: <reason>` per order.
const { Client } = require('pg');
const { ethers } = require('ethers');

// The well-known first anvil / hardhat development key (public test key).
const TEST_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const wallet = new ethers.Wallet(TEST_KEY);

const TYPES = {
  OrderComponents: [
    { name: 'offerer', type: 'address' },
    { name: 'zone', type: 'address' },
    { name: 'offer', type: 'OfferItem[]' },
    { name: 'consideration', type: 'ConsiderationItem[]' },
    { name: 'orderType', type: 'uint8' },
    { name: 'startTime', type: 'uint256' },
    { name: 'endTime', type: 'uint256' },
    { name: 'zoneHash', type: 'bytes32' },
    { name: 'salt', type: 'uint256' },
    { name: 'conduitKey', type: 'bytes32' },
    { name: 'counter', type: 'uint256' },
  ],
  OfferItem: [
    { name: 'itemType', type: 'uint8' },
    { name: 'token', type: 'address' },
    { name: 'identifierOrCriteria', type: 'uint256' },
    { name: 'startAmount', type: 'uint256' },
    { name: 'endAmount', type: 'uint256' },
  ],
  ConsiderationItem: [
    { name: 'itemType', type: 'uint8' },
    { name: 'token', type: 'address' },
    { name: 'identifierOrCriteria', type: 'uint256' },
    { name: 'startAmount', type: 'uint256' },
    { name: 'endAmount', type: 'uint256' },
    { name: 'recipient', type: 'address' },
  ],
};

const MAX = 2n ** 256n;
/** the number a legacy spelling means (what 0042 normalises it to), or throw */
const uint = (raw) => {
  const text = String(raw).trim();
  let n;
  if (/^[+]?[0-9]+$/.test(text) || /^-0+$/.test(text)) n = BigInt(text.replace(/^[+-]/, ''));
  else if (/^0[xX][0-9a-fA-F]+$/.test(text)) n = BigInt(`0x${text.slice(2)}`);
  else throw new Error(`not a number: ${JSON.stringify(text).slice(0, 40)}`);
  if (n >= MAX) throw new Error('>= 2^256');
  return n.toString();
};
const address = (raw) => {
  const text = String(raw ?? '').trim();
  if (!/^0[xX][0-9a-fA-F]{40}$/.test(text)) throw new Error(`not an address: ${JSON.stringify(text).slice(0, 40)}`);
  return `0x${text.slice(2).toLowerCase()}`;
};

/** the client's sortConsiderations, on the strings as stored (as signed) */
const sortConsiderations = (items) =>
  [...items].sort((a, b) => {
    if (a.item_type !== b.item_type) return Number(b.item_type) - Number(a.item_type);
    const sa = BigInt(uint(a.start_amount));
    const sb = BigInt(uint(b.start_amount));
    if (sa !== sb) return sb > sa ? 1 : -1;
    return a.recipient > b.recipient ? 1 : -1;
  });

(async () => {
  const [database, ...keep] = process.argv.slice(2);
  const client = new Client({
    host: '127.0.0.1',
    port: Number(process.env.UPGRADE_PG_PORT),
    database,
    user: 'lootex',
    password: 'lootexpassword',
  });
  await client.connect();
  const { rows: orders } = await client.query(
    `SELECT id, encode(offerer, 'escape') AS offerer, encode(zone, 'escape') AS zone, order_type, start_time, end_time,
            encode(zone_hash, 'escape') AS zone_hash, encode(salt, 'escape') AS salt,
            encode(conduit_key, 'escape') AS conduit_key, counter, encode(exchange_address, 'escape') AS exchange_address, chain_id
       FROM seaport_order ORDER BY id`,
  );
  for (const o of orders) {
    if (keep.includes(o.id)) {
      console.log(`kept ${o.id}: placeholder hash on purpose`);
      continue;
    }
    const { rows: items } = await client.query(
      `SELECT side, item_type, encode(token, 'escape') AS token, encode(identifier_or_criteria, 'escape') AS idc,
              encode(start_amount, 'escape') AS start_amount, encode(end_amount, 'escape') AS end_amount,
              encode(recipient, 'escape') AS recipient
         FROM seaport_order_asset WHERE seaport_order_id = $1 ORDER BY id`,
      [o.id],
    );
    let hash;
    let signature = null;
    try {
      const item = (i) => ({
        itemType: i.item_type,
        token: address(i.token),
        identifierOrCriteria: uint(i.idc),
        startAmount: uint(i.start_amount),
        endAmount: uint(i.end_amount),
      });
      const parameters = {
        offerer: address(o.offerer),
        zone: address(o.zone),
        offer: items.filter((i) => i.side === 0).map(item),
        consideration: sortConsiderations(items.filter((i) => i.side === 1)).map((i) => ({
          ...item(i),
          recipient: address(i.recipient),
        })),
        orderType: o.order_type,
        startTime: String(o.start_time),
        endTime: String(o.end_time),
        zoneHash: o.zone_hash,
        salt: uint(o.salt),
        conduitKey: o.conduit_key,
        counter: uint(o.counter),
      };
      hash = ethers.utils._TypedDataEncoder.hashStruct('OrderComponents', TYPES, parameters);
      if (parameters.offerer === wallet.address.toLowerCase()) {
        const domain = { name: 'Seaport', version: '1.6', chainId: o.chain_id, verifyingContract: address(o.exchange_address) };
        signature = await wallet._signTypedData(domain, TYPES, parameters);
        if (ethers.utils.verifyTypedData(domain, TYPES, parameters, signature) !== wallet.address) {
          throw new Error('signature does not verify');
        }
      }
    } catch (error) {
      // a value no maker could have signed: the migrations quarantine it
      console.log(`kept ${o.id}: ${error.message}`);
      continue;
    }
    // a database error is not a fixture decision: it stops the test (two
    // seeded orders with the same parameters would share a hash: unique key)
    const { rows: [old] } = await client.query(`SELECT hash FROM seaport_order WHERE id = $1`, [o.id]);
    await client.query(
      `UPDATE seaport_order SET hash = convert_to($2, 'UTF8'),
              signature = coalesce(convert_to($3, 'UTF8'), signature) WHERE id = $1`,
      [o.id, hash, signature],
    );
    // the order's activity rows name it by hash
    await client.query(`UPDATE seaport_order_history SET hash = convert_to($2, 'UTF8') WHERE hash = $1`, [old.hash, hash]);
    console.log(`signed ${o.id} ${hash}${signature ? ' (test key signature)' : ''}`);
  }
  await client.end();
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
