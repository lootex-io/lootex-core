/**
 * Review 4, U20: `isValidateSeaportOrdersSignature` logged the raw viem error
 * with `console.error` — a viem error carries the RPC URL (CHAIN_RPC_URL_* may
 * hold an API key). Now: the Nest logger, URLs cut, and still fail closed.
 */
import { ActiveChainConfig } from '@/common/utils/chain.config';
import { OrderService } from './order.service';
import { RpcHandlerService } from '@/core/third-party-api/rpc/rpc-handler.service';

const SECRET = 'sekret-api-key-123';

describe('isValidateSeaportOrdersSignature: an RPC failure is logged without the URL (U20)', () => {
  it('logs through the logger, never console, with the URL cut, and refuses', async () => {
    const logger = { debug: jest.fn(), log: jest.fn(), warn: jest.fn(), error: jest.fn() };
    const service = Object.assign(Object.create(OrderService.prototype), {
      logger,
      // nothing listens on port 9: the call fails at once
      // review 8 A1: the real factory method over a stubbed (keyed) endpoint URL
      rpcHandlerService: Object.assign(Object.create(RpcHandlerService.prototype), {
        getRpcUrl: () => `http://127.0.0.1:9/v2/${SECRET}`,
      }),
    }) as OrderService;
    const consoleSpies = (['error', 'warn', 'log', 'info', 'debug'] as const).map((m) =>
      jest.spyOn(console, m).mockImplementation(() => undefined),
    );
    try {
      const ok = await service.isValidateSeaportOrdersSignature(
        ActiveChainConfig.id,
        ActiveChainConfig.contracts.seaport[0],
        [
          {
            parameters: {
              offerer: `0x${'11'.repeat(20)}`,
              zone: `0x${'00'.repeat(20)}`,
              zoneHash: `0x${'00'.repeat(32)}`,
              startTime: 1,
              endTime: 2,
              orderType: 0,
              offer: [],
              consideration: [],
              totalOriginalConsiderationItems: 0,
              salt: '0x1',
              conduitKey: `0x${'00'.repeat(32)}`,
              counter: '0',
            },
            // not an EOA signature: goes to the RPC fallback
            signature: '0x',
          },
        ] as any,
      );
      expect(ok).toBe(false);
      for (const spy of consoleSpies) expect(spy).not.toHaveBeenCalled();
      const logged = [...logger.warn.mock.calls, ...logger.error.mock.calls]
        .flat()
        .map(String)
        .join('\n');
      expect(logged).toMatch(/validation failed/i);
      expect(logged).not.toContain(SECRET);
    } finally {
      consoleSpies.forEach((s) => s.mockRestore());
    }
  }, 20_000);
});
