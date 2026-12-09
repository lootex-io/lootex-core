/**
 * Review 4 (W8, B11 currency): a failing price feed was logged with the raw
 * ethers error text, which names the RPC URL (PRICE_FEED_RPC_URL, provider
 * key in the path). The log keeps scheme://host only.
 */
import { CurrencyTasksService } from './currency.price.service';

// @types/jest is not installed in this workspace; declare the globals used here.
declare const describe: any, it: any, expect: any, jest: any;

describe('price feed failure log', () => {
  it('names the host of the RPC endpoint, never its path / key', async () => {
    const failing = {
      updatePricesToCache: jest.fn().mockRejectedValue(
        new Error(
          'missing response (requestBody="{}", requestMethod="POST", serverError={}, url="https://eth-mainnet.example.io/v2/SECRETKEY123", code=SERVER_ERROR, version=web/5.7.1)',
        ),
      ),
    };
    const service = new CurrencyTasksService(failing as any, {} as any);
    const warn = jest.fn();
    (service as any).logger = { warn, log: jest.fn() };
    await (service as any).updatePrices();
    expect(warn).toHaveBeenCalledTimes(1);
    const text = String(warn.mock.calls[0][0]);
    expect(text).toContain('https://eth-mainnet.example.io');
    expect(text).not.toContain('SECRETKEY123');
  });
});
