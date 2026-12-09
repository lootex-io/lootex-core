import { ethers } from 'ethers';
import { EIP_712_ORDER_TYPE } from '@/api/v3/order/constants';
import {
  SEAPORT_ORDER_TYPES,
  SEARCH_BUDGET_MS,
  findSignedItemOrder,
  permutations,
  seaportOrderHash,
  storedUint,
} from './signed-order-hash';
import { hasSignedPositions, signedItems } from './signed-items';

// The well-known first anvil / hardhat development key (public test key, no funds anywhere real).
const TEST_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const wallet = new ethers.Wallet(TEST_KEY);
const ZERO32 = `0x${'0'.repeat(64)}`;
const NATIVE = `0x${'0'.repeat(40)}`;
const NFT = '0xfc8E7Bda94874F6bAa591DD70AF0fdA1FCa201AB'; // EIP-55, as the HEAD DTO stored it
// mixed-case fee recipients: as strings '0xB…' < '0xaa…' ('B' 0x42 < 'a' 0x61);
// lowercased, '0xaa…' < '0xbb…' -- the order flips (X7)
const FEE_B = '0xBb00000000000000000000000000000000000001'; // EIP-55
const FEE_A = '0xaa00000000000000000000000000000000000000'; // EIP-55 (no letter to capitalise but the a's)

/** a listing the way the client signs it (consideration in sortConsiderations' order, as strings) */
const signedListing = () => {
  const parameters = {
    offerer: wallet.address,
    zone: NATIVE,
    offer: [{ itemType: 2, token: NFT, identifierOrCriteria: '7', startAmount: '1', endAmount: '1' }],
    consideration: [
      { itemType: 0, token: NATIVE, identifierOrCriteria: '0', startAmount: '950', endAmount: '950', recipient: wallet.address },
      { itemType: 0, token: NATIVE, identifierOrCriteria: '0', startAmount: '25', endAmount: '25', recipient: FEE_B },
      { itemType: 0, token: NATIVE, identifierOrCriteria: '0', startAmount: '25', endAmount: '25', recipient: FEE_A },
    ],
    orderType: 1,
    startTime: '1700000000',
    endTime: '2000000000',
    zoneHash: ZERO32,
    salt: `0x${'0'.repeat(48)}${'1234abcd'.repeat(2)}`,
    conduitKey: ZERO32,
    counter: '0',
  };
  return parameters;
};

/** the rows HEAD stored, after 202612080043 lowercased every address (no item_index) */
type Row = {
  side: number;
  itemType: number;
  token: string;
  identifierOrCriteria: string;
  startAmount: string;
  endAmount: string;
  recipient?: string;
  itemIndex: number | null;
};
const storedRowsAfter0043 = (p: ReturnType<typeof signedListing>, readOrder: number[]): Row[] => {
  const rows: Row[] = [
    ...p.offer.map((i) => ({ ...i, side: 0, token: i.token.toLowerCase(), itemIndex: null as number | null })),
    ...p.consideration.map((i) => ({
      ...i,
      side: 1,
      token: i.token.toLowerCase(),
      recipient: i.recipient.toLowerCase(),
      itemIndex: null as number | null,
    })),
  ];
  return readOrder.map((i) => rows[i]);
};

const orderPart = (p: ReturnType<typeof signedListing>) => ({
  offerer: p.offerer.toLowerCase(),
  zone: p.zone,
  orderType: p.orderType,
  startTime: p.startTime,
  endTime: p.endTime,
  zoneHash: p.zoneHash,
  salt: p.salt,
  conduitKey: p.conduitKey,
  counter: p.counter,
});

describe('Seaport order hash of stored parameters (review 6, X7: signed order parameters are immutable)', () => {
  it('uses the same EIP-712 types as the API that verifies signatures', () => {
    expect(SEAPORT_ORDER_TYPES).toEqual(EIP_712_ORDER_TYPE);
  });

  it('equals the EIP-712 struct hash of the signed order (what Seaport getOrderHash returns) and the one the test key signed', async () => {
    const p = signedListing();
    const expected = ethers.utils._TypedDataEncoder.hashStruct('OrderComponents', EIP_712_ORDER_TYPE, p);
    expect(seaportOrderHash(orderPart(p), p.offer, p.consideration)).toBe(expected);
    const domain = { name: 'Seaport', version: '1.6', chainId: 1868, verifyingContract: `0x${'0'.repeat(39)}1` };
    const signature = await wallet._signTypedData(domain, EIP_712_ORDER_TYPE, p);
    expect(ethers.utils.verifyTypedData(domain, EIP_712_ORDER_TYPE, p, signature)).toBe(wallet.address);
    // the digest the key signed is built on exactly this struct hash
    expect(ethers.utils._TypedDataEncoder.hash(domain, EIP_712_ORDER_TYPE, p)).toBe(
      ethers.utils.keccak256(
        ethers.utils.concat([
          '0x1901',
          ethers.utils._TypedDataEncoder.hashDomain(domain),
          expected,
        ]),
      ),
    );
  });

  it('lowercasing offerer, zone, token and recipient does not change the hash (addresses hash as 20 bytes)', () => {
    const p = signedListing();
    const upper = (a: string) => `0x${a.slice(2).toUpperCase()}`;
    const lower = seaportOrderHash(
      orderPart(p),
      p.offer.map((i) => ({ ...i, token: i.token.toLowerCase() })),
      p.consideration.map((i) => ({ ...i, token: i.token.toLowerCase(), recipient: i.recipient.toLowerCase() })),
    );
    const mixed = seaportOrderHash(
      { ...orderPart(p), offerer: upper(p.offerer), zone: upper(p.zone) },
      p.offer.map((i) => ({ ...i, token: upper(i.token) })),
      p.consideration.map((i) => ({ ...i, token: upper(i.token), recipient: upper(i.recipient) })),
    );
    expect(lower).toBe(mixed);
    expect(lower).toBe(seaportOrderHash(orderPart(p), p.offer, p.consideration));
  });

  it('202612080051 salt padding (and 202612080042 leading-zero / decimal normalisation) keep the uint256 value and the hash', () => {
    const p = signedListing();
    const base = seaportOrderHash(orderPart(p), p.offer, p.consideration);
    const digits = p.salt.slice(2).replace(/^0+/, ''); // 1-63 hex digits, as 0042 left them
    expect(digits.length).toBeGreaterThan(0);
    expect(digits.length).toBeLessThan(64);
    // 0051: '0x' || lpad(digits, 64, '0')
    const padded = `0x${digits.padStart(64, '0')}`;
    for (const salt of [`0x${digits}`, padded, `0X${digits}`, `0x${'0'.repeat(70)}${digits}`, storedUint(p.salt).toString(), `000${storedUint(p.salt).toString()}`]) {
      expect(storedUint(salt).eq(storedUint(p.salt))).toBe(true);
      expect(seaportOrderHash({ ...orderPart(p), salt }, p.offer, p.consideration)).toBe(base);
    }
    // every length 1..63 of hex digits: padding is the same number
    for (let n = 1; n <= 63; n += 1) {
      const short = `0x${'f'.repeat(n)}`;
      expect(storedUint(`0x${'f'.repeat(n).padStart(64, '0')}`).eq(storedUint(short))).toBe(true);
    }
    // a hex salt read as DECIMAL would be another number: storage tells them apart by the 0x prefix
    expect(storedUint('0x10').eq(storedUint('10'))).toBe(false);
    expect(() => storedUint('+5')).toThrow();
    expect(() => storedUint('1.5')).toThrow();
    expect(() => storedUint(`0x1${'0'.repeat(64)}`)).toThrow(); // >= 2^256
  });

  it('X7: a legacy listing with equal-amount fees to mixed-case recipients - the stored order of every read order is found and persisted, and the reconstructed hash equals the stored hash', async () => {
    const p = signedListing();
    const stored = ethers.utils._TypedDataEncoder.hashStruct('OrderComponents', EIP_712_ORDER_TYPE, p);
    for (const readOrder of permutations(4)) {
      const rows = storedRowsAfter0043(p, readOrder);
      const offer = rows.filter((r) => r.side === 0);
      const consideration = rows.filter((r) => r.side === 1);
      const found = await findSignedItemOrder(orderPart(p), offer, consideration, stored);
      expect(found.outcome).toBe('matched');
      if (found.outcome !== 'matched') return;
      // persist item_index as the repair does
      found.offer.forEach((pos, index) => (offer[pos].itemIndex = index));
      found.consideration.forEach((pos, index) => (consideration[pos].itemIndex = index));
      expect(hasSignedPositions(rows)).toBe(true);
      const reconstructed = seaportOrderHash(orderPart(p), signedItems(rows, 0), signedItems(rows, 1));
      expect(reconstructed).toBe(stored);
      expect(signedItems(rows, 1).map((i) => i.recipient)).toEqual([
        wallet.address.toLowerCase(),
        FEE_B.toLowerCase(),
        FEE_A.toLowerCase(),
      ]);
    }
  });

  it('parameters that hash to another order (a changed amount, counter or salt) match no item order', async () => {
    const p = signedListing();
    const stored = ethers.utils._TypedDataEncoder.hashStruct('OrderComponents', EIP_712_ORDER_TYPE, p);
    const rows = storedRowsAfter0043(p, [0, 1, 2, 3]);
    const offer = rows.filter((r) => r.side === 0);
    const consideration = rows.filter((r) => r.side === 1);
    // review 7 Y7: the read order and the 2 tie-group orders of the old sort
    // first, then all 3! orders (was: tried 6, the 3! orders only)
    expect(await findSignedItemOrder({ ...orderPart(p), counter: '1' }, offer, consideration, stored)).toEqual({ outcome: 'no-match', tried: 1 + 2 + 6 });
    consideration[1] = { ...consideration[1], startAmount: '26', endAmount: '26' };
    expect((await findSignedItemOrder(orderPart(p), offer, consideration, stored)).outcome).toBe('no-match');
  });

  it('a value that is not hashable (junk recipient, salt with a sign) is reported, never guessed', async () => {
    const p = signedListing();
    const rows = storedRowsAfter0043(p, [0, 1, 2, 3]);
    const offer = rows.filter((r) => r.side === 0);
    const consideration = rows.filter((r) => r.side === 1);
    expect((await findSignedItemOrder({ ...orderPart(p), salt: '+5' }, offer, consideration, ZERO32)).outcome).toBe('unhashable');
    consideration[2] = { ...consideration[2], recipient: 'garbage' };
    expect((await findSignedItemOrder(orderPart(p), offer, consideration, ZERO32)).outcome).toBe('unhashable');
  });

  it('permutations: every order once, the given order first', () => {
    const all = [...permutations(4)].map((p) => p.join(''));
    expect(all[0]).toBe('0123');
    expect(new Set(all).size).toBe(24);
    expect([...permutations(0)]).toEqual([[]]);
  });
});

// ---- review 7 Y7: the search does not stall the API's event loop ----

/** a listing with 1 offer item and `n` consideration items, signed in sortConsiderations' order */
const wideListing = (n: number, ties: number[] = []) => {
  const p = signedListing();
  const amounts = Array.from({ length: n }, (_, i) => String(1000 - i * 10));
  // `ties`: positions whose amount equals the one before (a tie the old sort left to row order)
  for (const t of ties) amounts[t] = amounts[t - 1];
  p.consideration = amounts.map((amount, i) => ({
    itemType: 0,
    token: NATIVE,
    identifierOrCriteria: '0',
    startAmount: amount,
    endAmount: amount,
    recipient: ethers.utils.getAddress(`0x${(i + 1).toString(16).padStart(40, 'c')}`),
  }));
  return p;
};
const hashOf = (p: ReturnType<typeof signedListing>) =>
  ethers.utils._TypedDataEncoder.hashStruct('OrderComponents', EIP_712_ORDER_TYPE, p);
const itemsOf = (p: ReturnType<typeof signedListing>, readOrder: number[]) =>
  readOrder.map((i) => ({ ...p.consideration[i], recipient: p.consideration[i].recipient.toLowerCase() }));

describe('Y7: the signed item order search is bounded by tie groups, yields, and is time-boxed', () => {
  it('8 consideration items read in reverse, the last two tied: found within the tie groups (3 tries at most: the read order, then the 2 tie-group orders), not by walking 8! orders', async () => {
    const p = wideListing(8, [7]);
    const readOrder = [7, 6, 5, 4, 3, 2, 1, 0];
    const found: any = await findSignedItemOrder(
      orderPart(p),
      p.offer.map((i) => ({ ...i, token: i.token.toLowerCase() })),
      itemsOf(p, readOrder),
      hashOf(p),
    );
    expect(found.outcome).toBe('matched');
    expect(found.tried).toBeLessThanOrEqual(3);
    expect(found.consideration.map((pos: number) => readOrder[pos])).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
  });

  it('a no-match over 8 items yields to the event loop while it searches (other requests are served meanwhile)', async () => {
    const p = wideListing(8);
    let turns = 0;
    let stop = false;
    const spin = () => {
      if (stop) return;
      turns += 1;
      setImmediate(spin);
    };
    setImmediate(spin);
    const found: any = await findSignedItemOrder(
      orderPart(p),
      p.offer.map((i) => ({ ...i, token: i.token.toLowerCase() })),
      itemsOf(p, [0, 1, 2, 3, 4, 5, 6, 7]),
      `0x${'ab'.repeat(32)}`,
    );
    stop = true;
    expect(found.outcome).toBe('no-match');
    expect(turns).toBeGreaterThan(10);
    // 8! = 40,320 hashes: about 2 s on a laptop, more on a 2-vCPU CI runner;
    // the search's own time box (SEARCH_BUDGET_MS) is the real bound
  }, SEARCH_BUDGET_MS + 10_000);

  it('a search past its time box ends as "deferred" (decided at a later start), never as a no-match', async () => {
    const p = wideListing(8);
    const found: any = await (findSignedItemOrder as any)(
      orderPart(p),
      p.offer.map((i) => ({ ...i, token: i.token.toLowerCase() })),
      itemsOf(p, [0, 1, 2, 3, 4, 5, 6, 7]),
      `0x${'ab'.repeat(32)}`,
      { deadlineMs: 0 },
    );
    expect(found.outcome).toBe('deferred');
  });
});
