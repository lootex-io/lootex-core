import { OrderStateService } from './order-state.service';
import { atBlock } from './read-at';
import { isContractRevert, isInfrastructureError } from '@/common/errors/infrastructure-errors';
import { fromRpc } from '@/common/utils/poller-retry';

declare const describe: any, it: any, expect: any, jest: any;

/**
 * Review 8 Z15: a revert is the contract's answer and final at once (Y9),
 * so only what is unmistakably a revert may count as one: a JSON-RPC error
 * code 3, revert data, or a node message that STARTS with "execution
 * reverted". As found any eth_call failure whose node text contained
 * "revert" anywhere was a revert: a gateway / proxy error page mentioning the
 * word read the owner as zero and invalidated the listing for good.
 */
const serviceWith = (error: unknown): any =>
  Object.assign(Object.create(OrderStateService.prototype), {
    logger: { warn: jest.fn(), error: jest.fn() },
    // review 10 T1: the owner read opens its read session itself (a revert
    // is valid for the session's block); the call is what fails here
    openReadSession: jest.fn().mockResolvedValue({
      block: 1,
      call: jest.fn().mockRejectedValue(Object.assign(new Error('chain read'), { cause: error })),
    }),
  });

// what ethers v5 gives for a failed eth_call that a GATEWAY answered
const gatewayErrors = [
  {
    code: 'CALL_EXCEPTION',
    data: '0x',
    error: { message: '502 Bad Gateway: upstream connection reverted to standby pool' },
  },
  {
    code: 'CALL_EXCEPTION',
    data: '0x',
    error: {
      body: '{"jsonrpc":"2.0","id":1,"error":{"code":-32000,"message":"gateway: request reverted by rate limiter"}}',
    },
  },
  {
    code: 'CALL_EXCEPTION',
    data: '0x',
    error: { error: { message: 'proxy error: the backend reverted the connection' } },
  },
];

// what nodes answer for a real revert
const reverts = [
  { code: 'CALL_EXCEPTION', data: '0xdf2d9b42' },
  { code: 'CALL_EXCEPTION', data: '0x', error: { message: 'execution reverted' } },
  {
    code: 'CALL_EXCEPTION',
    data: '0x',
    error: { body: '{"jsonrpc":"2.0","id":1,"error":{"code":3,"message":"execution reverted: ERC721: invalid token ID","data":"0x08c379a0"}}' },
  },
  {
    code: 'CALL_EXCEPTION',
    data: '0x',
    error: { body: '{"jsonrpc":"2.0","id":1,"error":{"code":-32000,"message":"execution reverted"}}' },
  },
  Object.assign(new Error('execution reverted'), { code: -32000 }),
  Object.assign(new Error('x'), { code: 3, data: '0x' }),
];

describe('Z15: a revert is only what is unmistakably one', () => {
  it('a gateway error that mentions "revert" is the node\'s failure: no owner verdict, an error', async () => {
    for (const error of gatewayErrors) {
      await expect(
        serviceWith(error).getErc721OwnerOnChain(1868, '0xabc', '1', atBlock(1, 'test')),
      ).rejects.toThrow();
    }
  });

  it('a revert (code 3, revert data, "execution reverted" prefix) is the contract\'s answer: no owner', async () => {
    for (const error of reverts) {
      expect(
        await serviceWith(error).getErc721OwnerOnChain(1868, '0xabc', '1', atBlock(1, 'test')),
      ).toBe('0x0000000000000000000000000000000000000000');
    }
  });

  it('the classifier: gateway texts are not reverts; past the RPC boundary they are infrastructure errors', () => {
    expect(gatewayErrors.map(isContractRevert)).toEqual(gatewayErrors.map(() => false));
    expect(reverts.map(isContractRevert)).toEqual(reverts.map(() => true));
    // a node failure that passed the RPC boundary is transient, never a revert
    const transient = fromRpc(Object.assign(new Error('timeout'), { code: 'TIMEOUT' }), 'eth_call');
    expect(isContractRevert(transient)).toBe(false);
    expect(isInfrastructureError(transient)).toBe(true);
  });
});
