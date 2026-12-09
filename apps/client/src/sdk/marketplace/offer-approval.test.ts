import { maxUint256 } from 'viem';
import { describe, expect, it } from 'vitest';
import {
  type OpenOfferForApproval,
  getOfferApprovalAmount,
} from './offer-approval';

const MAKER = '0x1111111111111111111111111111111111111111';
const OTHER = '0x3333333333333333333333333333333333333333';
const WETH = '0x4200000000000000000000000000000000000006';
const USDC = '0x5555555555555555555555555555555555555555';
const NOW = 1_000_000;
const NFT = '0x0721000000000000000000000000000000000721';
const ZERO = `0x${'0'.repeat(40)}`;
const ZERO32 = `0x${'0'.repeat(64)}`;
const E = 10n ** 18n;

const offer = (
  amount: bigint,
  {
    maker = MAKER,
    token = WETH,
    available,
    category = 'offer',
    endTime = NOW + 100,
  }: {
    maker?: string;
    token?: string;
    available?: bigint;
    category?: string;
    endTime?: number;
  } = {},
): OpenOfferForApproval => ({
  offerer: maker,
  category,
  endTime,
  seaportOrder: {
    // the signed parameters of an item offer, as the order book returns them
    // (T13: only offers that pass the shape check count)
    parameters: {
      offerer: maker,
      zone: ZERO,
      zoneHash: ZERO32,
      conduitKey: ZERO32,
      orderType: 1,
      startTime: String(NOW - 100),
      endTime: String(endTime),
      salt: ZERO32,
      counter: '0',
      offer: [
        {
          itemType: 1,
          token,
          identifierOrCriteria: '0',
          startAmount: amount.toString(),
          endAmount: amount.toString(),
          availableAmount: available?.toString(),
        },
      ],
      consideration: [
        {
          itemType: 2,
          token: NFT,
          identifierOrCriteria: '1',
          startAmount: '1',
          endAmount: '1',
          recipient: maker,
        },
      ],
      totalOriginalConsiderationItems: 1,
    },
  },
});

const amountFor = (openOffers: OpenOfferForApproval[], unlimited = false) =>
  getOfferApprovalAmount({
    maker: MAKER.toUpperCase().replace('0X', '0x'),
    currency: WETH,
    openOffers,
    newOffersAmount: 2n * E,
    unlimited,
    now: NOW,
  });

describe('getOfferApprovalAmount (open item: no unlimited WETH approval by default)', () => {
  it('no open offers: exactly the new offer', () => {
    expect(amountFor([])).toEqual({ required: 2n * E, approve: 2n * E });
  });

  it('several open offers: their sum plus the new offer', () => {
    expect(amountFor([offer(1n * E), offer(3n * E)]).approve).toBe(6n * E);
  });

  it('a partially filled offer counts only what is left', () => {
    expect(amountFor([offer(10n * E, { available: 4n * E })]).approve).toBe(
      6n * E,
    );
    // an available figure above the start amount is not believed
    expect(amountFor([offer(1n * E, { available: 9n * E })]).approve).toBe(
      3n * E,
    );
  });

  it('other currencies, other makers, listings and expired offers are ignored', () => {
    expect(
      amountFor([
        offer(5n * E, { token: USDC }),
        offer(5n * E, { maker: OTHER }),
        offer(5n * E, { category: 'listing' }),
        offer(5n * E, { endTime: NOW }),
      ]).approve,
    ).toBe(2n * E);
  });

  it('unfunded (not fillable) offers are not counted (product owner 2026-12-07)', () => {
    const unfunded = { ...offer(5n * E), isFillable: false };
    const active = { ...offer(1n * E), isFillable: true };
    expect(amountFor([unfunded, active]).approve).toBe(3n * E);
  });

  it('unlimited only on opt-in; the required figure stays the real one', () => {
    expect(amountFor([offer(1n * E)], true)).toEqual({
      required: 3n * E,
      approve: maxUint256,
    });
  });

  it('BigInt throughout: amounts beyond 2^53 are exact', () => {
    const big = 2n ** 200n + 1n;
    expect(amountFor([offer(big), offer(big)]).approve).toBe(2n * big + 2n * E);
  });

  it('an unreadable amount is skipped, never read through Number()', () => {
    const broken = offer(1n);
    (
      broken.seaportOrder?.parameters?.offer?.[0] as { startAmount: string }
    ).startAmount = '1e21';
    expect(amountFor([broken]).approve).toBe(2n * E);
  });

  it('refuses a negative new amount', () => {
    expect(() =>
      getOfferApprovalAmount({
        maker: MAKER,
        currency: WETH,
        openOffers: [],
        newOffersAmount: -1n,
      }),
    ).toThrow();
  });
});

describe('T13: the open offers read are shape-checked and bounded', () => {
  type Params = Record<string, unknown> & {
    offer: Record<string, unknown>[];
    consideration: Record<string, unknown>[];
  };
  const edited = (amount: bigint, fn: (p: Params) => void) => {
    const o = offer(amount);
    fn(o.seaportOrder?.parameters as unknown as Params);
    return o;
  };

  it('an amount above 2^256 - 1 is not counted', () => {
    const huge = edited(1n, (p) => {
      p.offer[0].startAmount = (maxUint256 + 1n).toString();
      p.offer[0].endAmount = (maxUint256 + 1n).toString();
    });
    expect(amountFor([huge]).approve).toBe(2n * E);
  });

  it('a total above 2^256 - 1 is refused, never wrapped or saturated', () => {
    expect(() => amountFor([offer(maxUint256), offer(maxUint256)])).toThrow(/more than any allowance/);
  });

  it('a non-canonical amount ("0100") is not counted', () => {
    const odd = edited(1n, (p) => {
      p.offer[0].startAmount = '0100';
      p.offer[0].endAmount = '0100';
    });
    expect(amountFor([odd]).approve).toBe(2n * E);
  });

  it("an order signed by someone else, or whose NFT does not go to the maker, is not counted", () => {
    const otherSigner = edited(5n * E, (p) => {
      p.offerer = OTHER;
    });
    const nftElsewhere = edited(5n * E, (p) => {
      p.consideration[0].recipient = OTHER;
    });
    expect(amountFor([otherSigner, nftElsewhere]).approve).toBe(2n * E);
  });

  it('a listing shape labelled "offer" is not counted', () => {
    const listingShape = edited(5n * E, (p) => {
      p.offer = [{ itemType: 2, token: NFT, identifierOrCriteria: '1', startAmount: '1', endAmount: '1' }];
      p.consideration = [
        { itemType: 1, token: WETH, identifierOrCriteria: '0', startAmount: (5n * E).toString(), endAmount: (5n * E).toString(), recipient: MAKER },
      ];
    });
    expect(amountFor([listingShape]).approve).toBe(2n * E);
  });

  it('an open offer with no signed parameters is not counted', () => {
    expect(amountFor([{ offerer: MAKER, category: 'offer', endTime: NOW + 100 }]).approve).toBe(2n * E);
  });

  it('property (seeded): the approval is the new amount plus exactly the valid offers, whatever junk is mixed in', () => {
    let seed = 1208;
    const rnd = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed % n;
    };
    for (let run = 0; run < 200; run++) {
      const offers: OpenOfferForApproval[] = [];
      let expected = 2n * E;
      for (let i = rnd(8); i > 0; i--) {
        const amount = BigInt(1 + rnd(1000)) * 10n ** BigInt(rnd(30));
        const kind = rnd(5);
        if (kind === 0) {
          offers.push(offer(amount));
          expected += amount;
        } else if (kind === 1) {
          offers.push(offer(amount, { maker: OTHER }));
        } else if (kind === 2) {
          offers.push(
            edited(amount, (p) => {
              p.offer[0].startAmount = `-${amount}`;
            }),
          );
        } else if (kind === 3) {
          offers.push(offer(amount, { token: USDC }));
        } else {
          const left = amount / 2n;
          offers.push(offer(amount, { available: left }));
          expected += left;
        }
      }
      expect(amountFor(offers).required).toBe(expected);
    }
  });
});
