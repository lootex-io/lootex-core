import { ethers } from 'ethers';
import { ActiveChainConfig } from '@/common/utils/chain.config';
import { EIP_712_ORDER_TYPE } from './constants';
import { OrderService } from './order.service';
import { RpcHandlerService } from '@/core/third-party-api/rpc/rpc-handler.service';

declare const describe: any, it: any, expect: any, jest: any;

const SEAPORT = '0xa313d4f11e69a320a68167e7aafacea8f3413593';
const WETH = '0x4200000000000000000000000000000000000006';
const NFT = '0xfc8e7bda94874f6baa591dd70af0fda1fca201ab';
const ZERO = ethers.constants.AddressZero;

/** OrderService without Nest: only the collaborators a test hands in. */
const serviceWith = (collaborators: Record<string, unknown>): OrderService =>
  Object.assign(Object.create(OrderService.prototype), {
    logger: { debug: jest.fn(), warn: jest.fn(), error: jest.fn() },
    ...collaborators,
  });

describe('OrderService signature check', () => {
  const wallet = ethers.Wallet.createRandom();
  const parameters = {
    offerer: wallet.address,
    zone: ZERO,
    offer: [
      {
        itemType: 2,
        token: NFT,
        identifierOrCriteria: '1',
        startAmount: '1',
        endAmount: '1',
      },
    ],
    consideration: [
      {
        itemType: 0,
        token: ZERO,
        identifierOrCriteria: '0',
        startAmount: '100',
        endAmount: '100',
        recipient: wallet.address,
      },
    ],
    orderType: 0,
    startTime: 1,
    endTime: 2,
    zoneHash: ethers.constants.HashZero,
    salt: '1',
    conduitKey: ethers.constants.HashZero,
    counter: '0',
    totalOriginalConsiderationItems: 1,
  };
  const sign = (version: string) =>
    wallet._signTypedData(
      { name: 'Seaport', version, chainId: 1868, verifyingContract: SEAPORT },
      EIP_712_ORDER_TYPE,
      parameters,
    );

  // C6: with the wrong domain version every order fell through to an RPC call
  it('verifies an order signed for the configured Seaport version without any RPC call', async () => {
    expect(ActiveChainConfig.contracts.seaportVersion).toBe('1.6');
    const rpcHandlerService = { getRpcUrl: jest.fn() };
    const service = serviceWith({ rpcHandlerService });

    const valid = await service.isValidateSeaportOrdersSignature(1868, SEAPORT, [
      { parameters, signature: await sign('1.6') } as any,
    ]);

    expect(valid).toBe(true);
    expect(rpcHandlerService.getRpcUrl).not.toHaveBeenCalled();
  });

  // ethers accepts v = 0 / 1 for 27 / 28; Seaport does not, so such an order
  // could be stored and never filled
  it('leaves a signature with a non-canonical v to the Seaport fallback', async () => {
    // review 8 A1: the real RpcHandlerService.createViemPublicClient (the
    // factory) over a stubbed endpoint URL
    const rpcHandlerService = Object.assign(Object.create(RpcHandlerService.prototype), {
      getRpcUrl: jest.fn().mockReturnValue('http://127.0.0.1:1'),
    });
    const service = serviceWith({ rpcHandlerService });
    const errors = jest.spyOn(console, 'error').mockImplementation(() => {});
    const signature = await sign('1.6');
    const v = signature.slice(-2).toLowerCase() === '1b' ? '00' : '01';

    // review 8 A2: the fallback has nowhere to go (an RPC endpoint that can
    // not be reached): not accepted, as a 503 "try again" - as found a 400
    // "invalid signature"
    await expect(
      service.isValidateSeaportOrdersSignature(1868, SEAPORT, [
        { parameters, signature: `${signature.slice(0, -2)}${v}` } as any,
      ]),
    ).rejects.toMatchObject({ status: 503 });
    expect(rpcHandlerService.getRpcUrl).toHaveBeenCalled();
    errors.mockRestore();
  });

  it('does not accept a signature locally that was made for another version or by another key', async () => {
    // review 8 A1: the real RpcHandlerService.createViemPublicClient (the
    // factory) over a stubbed endpoint URL; the fallback is attempted (and has nowhere to go)
    const rpcHandlerService = Object.assign(Object.create(RpcHandlerService.prototype), {
      getRpcUrl: jest.fn().mockReturnValue('http://127.0.0.1:1'),
    });
    const service = serviceWith({ rpcHandlerService });
    const errors = jest.spyOn(console, 'error').mockImplementation(() => {});

    // review 8 A2: not accepted; the unreachable fallback is a 503, not a 400
    await expect(
      service.isValidateSeaportOrdersSignature(1868, SEAPORT, [
        { parameters, signature: await sign('1.4') } as any,
      ]),
    ).rejects.toMatchObject({ status: 503 });
    expect(rpcHandlerService.getRpcUrl).toHaveBeenCalled();
    errors.mockRestore();
  });
});

describe('OrderService fee check (through the order shape check)', () => {
  const offerer = '0x00000000000000000000000000000000000000a1';
  const creator = '0x00000000000000000000000000000000000000c1';
  const item = (
    itemType: number,
    token: string,
    amount: string,
    recipient?: string,
  ) => ({
    itemType,
    token,
    identifierOrCriteria: itemType >= 2 ? '1' : '0',
    startAmount: amount,
    endAmount: amount,
    ...(recipient ? { recipient } : {}),
  });
  const collection = (fee: Record<string, unknown> | null) =>
    serviceWith({
      collectionRepository: { findOne: jest.fn().mockResolvedValue(fee) },
      currencyRepository: {
        findAll: jest.fn().mockResolvedValue([{ address: ZERO }, { address: WETH }]),
      },
    });
  const withCreatorFee = collection({
    isCreatorFee: true,
    creatorFee: 5,
    creatorFeeAddress: creator,
  });
  const now = Math.floor(Date.now() / 1000);
  const order = (category: string, offer: unknown[], consideration: unknown[]) =>
    ({
      chainId: '1868',
      category,
      offerer,
      zone: ZERO,
      zoneHash: ethers.constants.HashZero,
      conduitKey: ethers.constants.HashZero,
      orderType: 1,
      startTime: String(now - 10),
      endTime: String(now + 3600),
      offer,
      consideration,
      totalOriginalConsiderationItems: consideration.length,
    }) as any;
  const listing = (...fees: ReturnType<typeof item>[]) =>
    order('listing', [item(2, NFT, '1')], [item(0, ZERO, '9500', offerer), ...fees]);
  const offer = (...fees: ReturnType<typeof item>[]) =>
    order('offer', [item(1, WETH, '10000')], [item(2, NFT, '1', offerer), ...fees]);

  it('accepts orders that pay the creator fee of the collection', async () => {
    await withCreatorFee.assertOrderShape(listing(item(0, ZERO, '500', creator)));
    await withCreatorFee.assertOrderShape(offer(item(1, WETH, '500', creator)));
    // more than due used to be fine; since review 2 (S4) a fee item pays
    // exactly the due fee (an overpaid "fee" on an offer is a bait)
    await expect(
      withCreatorFee.assertOrderShape(offer(item(1, WETH, '900', creator))),
    ).rejects.toThrow(/more than its fee/);
  });

  it('rejects orders that leave it out, underpay, or pay it in another currency', async () => {
    for (const bad of [
      listing(),
      // 5% of the price (9500 + 400) is 495
      listing(item(0, ZERO, '400', creator)),
      listing(item(1, WETH, '500', creator)),
      listing(item(0, ZERO, '500', offerer)),
      offer(),
      offer(item(1, WETH, '499', creator)),
    ]) {
      await expect(withCreatorFee.assertOrderShape(bad)).rejects.toMatchObject({
        status: 400,
      });
    }
  });

  it('rejects a shape whose stated category is the other one', async () => {
    await expect(
      withCreatorFee.assertOrderShape({ ...offer(item(1, WETH, '500', creator)), category: 'listing' }),
    ).rejects.toMatchObject({ status: 400 });
  });

  it('asks for nothing when the collection has no creator fee', async () => {
    await collection(null).assertOrderShape(listing());
    await collection({
      isCreatorFee: false,
      creatorFee: 5,
      creatorFeeAddress: creator,
    }).assertOrderShape(listing());
    await collection({
      isCreatorFee: true,
      creatorFee: 0,
      creatorFeeAddress: creator,
    }).assertOrderShape(offer());
  });
});
