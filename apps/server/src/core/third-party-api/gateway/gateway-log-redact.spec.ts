/**
 * Review 4 (W8, B11 gateway): a contract without totalSupply() was logged
 * with the raw ethers error, which names the RPC URL (provider key in the
 * path). The log keeps scheme://host only.
 */
import { GatewayService } from './gateway.service';
import { ActiveChainConfig } from '@/common/utils/chain.config';

// @types/jest is not installed in this workspace; declare the globals used here.
declare const describe: any, it: any, expect: any, jest: any;

describe('GatewayService log redaction', () => {
  it('getNftsByContractOnChain: no RPC path / key in the totalSupply warning', async () => {
    const rpc = {
      getTotalSupply: jest.fn().mockRejectedValue(
        new Error(
          'call revert exception (url="https://rpc.example.io/v2/SECRETKEY123", code=CALL_EXCEPTION, version=providers/5.7.2)',
        ),
      ),
    };
    const none = { supports: () => false };
    const gateway = new GatewayService(none as any, none as any, none as any, rpc as any);
    const warn = jest.fn();
    (gateway as any).logger = { warn, debug: jest.fn() };
    await gateway.getNftsByContractOnChain(
      `${ActiveChainConfig.id}` as any,
      '0x00000000000000000000000000000000000000aa',
      10,
      async () => undefined,
    );
    const text = warn.mock.calls.map((call: unknown[]) => String(call[0])).join('\n');
    expect(text).toContain('https://rpc.example.io');
    expect(text).not.toContain('SECRETKEY123');
  });
});
