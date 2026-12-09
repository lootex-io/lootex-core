/**
 * Review 2, attacker's-eye pass over the poller-facing handlers: the public
 * `PUT orders/sync/:chainId/:txHash` answers with one line per log. When a
 * handler failed, that line carried the raw error, and an ethers RPC error
 * message contains the request URL — CHAIN_RPC_URL_* may carry an API key.
 * Anybody could read it by syncing a transaction while the node misbehaves.
 */
import { ethers } from 'ethers';
import { ActiveChainConfig } from '@/common/utils/chain.config';
import { OrderService } from './order.service';

const TX = `0x${'ab'.repeat(32)}`;
const KEYED = 'https://rpc.example.invalid/v2/SECRET-API-KEY-123';

describe('public tx sync does not leak RPC URLs', () => {
  const saved = process.env.EVENT_POLLER_CONFIRMATIONS;
  const SEAPORT = '0x0000000000000000000000000000000000005ea7';
  const configured = ActiveChainConfig.contracts.seaport;
  beforeAll(() => {
    process.env.EVENT_POLLER_CONFIRMATIONS = '0';
    configured.push(SEAPORT);
  });
  afterAll(() => {
    process.env.EVENT_POLLER_CONFIRMATIONS = saved;
    configured.splice(configured.indexOf(SEAPORT), 1);
  });

  it('a handler failure is answered without the error text of the RPC layer', async () => {
    const seaport = SEAPORT;
    const pad = (a: string) => ethers.utils.hexZeroPad(a, 32);
    const log = {
      address: seaport,
      topics: [
        ethers.utils.id('OrderCancelled(bytes32,address,address)'),
        pad(`0x${'11'.repeat(20)}`),
        pad(`0x${'00'.repeat(20)}`),
      ],
      data: `0x${'22'.repeat(32)}`,
      logIndex: 0,
    };
    const service: any = Object.assign(Object.create(OrderService.prototype), {
      logger: { debug: jest.fn(), log: jest.fn(), warn: jest.fn(), error: jest.fn() },
      logService: { log: jest.fn() },
      gatewayService: {
        getTransactionReceipt: jest.fn(async () => ({ blockNumber: 100, blockHash: '0x1', logs: [log] })),
        getTransaction: jest.fn(async () => ({ data: '0x1234' })),
        getBlock: jest.fn(async () => ({ number: 200, timestamp: 1 })),
      },
    });
    service.handleOrderCancelledEvent = jest.fn(async () => {
      throw new Error(
        `chain read getOrderStatus failed: missing response (requestBody="{}", requestMethod="POST", url="${KEYED}", code=SERVER_ERROR)`,
      );
    });

    const answer = await service.syncSeaportOrderByTxHash(`${ActiveChainConfig.id}`, TX, {});
    expect(service.handleOrderCancelledEvent).toHaveBeenCalled();
    expect(JSON.stringify(answer)).not.toContain('SECRET-API-KEY');
    expect(JSON.stringify(answer)).not.toContain('rpc.example.invalid');
  });
});
