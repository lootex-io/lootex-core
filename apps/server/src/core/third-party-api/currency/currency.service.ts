import { Injectable, Logger } from '@nestjs/common';
import { ContractCallContext, Multicall } from 'ethereum-multicall';
import { ethers } from 'ethers';
import {
  CacheExpiredSeconds,
  ChainlinkFeedAbi,
  ChainlinkFeedCalls,
  ChainlinkUsdFeedAddress,
  StablecoinSymbols,
} from '@/core/third-party-api/currency/constants';
import { CacheService } from '@/common/cache/cache.service';
import { CachePrice } from '@/core/third-party-api/currency/interface';
import { ChainId } from '@/common/utils/types';
import { ActiveChainConfig } from '@/common/utils/chain.config';
import { createEthersProvider } from '@/core/clients/rpc-clients';

const PRICE_FEED_CHAIN_ID = 1;
const PRICE_FEED_TIMEOUT_MS = 10000;

@Injectable()
export class CurrencyService {
  private readonly logger = new Logger(CurrencyService.name);

  constructor(private readonly cacheService: CacheService) { }

  // <SYMBOL>USD, with a leading "W" stripped so wrapped tokens share the native price
  private get nativeSymbol(): string {
    return ActiveChainConfig.currency.symbol.toUpperCase().replace(/^W/, '');
  }

  /**
   * Reads the Chainlink USD feeds (native token of the active chain, USDC, USDT)
   * from Ethereum mainnet and stores them in the cache as `symbol-<SYMBOL>USD-price`.
   * Tries each configured RPC once and throws if all of them fail.
   */
  async updatePricesToCache(): Promise<void> {
    const symbols = [
      ...new Set([this.nativeSymbol, ...StablecoinSymbols]),
    ].filter((symbol) => ChainlinkUsdFeedAddress[symbol]);
    const contractCallContext: ContractCallContext[] = symbols.map(
      (symbol) => ({
        reference: `${symbol}USD`,
        contractAddress: ChainlinkUsdFeedAddress[symbol],
        abi: ChainlinkFeedAbi,
        calls: ChainlinkFeedCalls,
      }),
    );

    let lastError: Error = new Error('PRICE_FEED_RPC_URL is empty');
    for (const url of ActiveChainConfig.priceFeedRpc) {
      try {
        const provider = createEthersProvider(
          url,
          PRICE_FEED_CHAIN_ID,
          PRICE_FEED_TIMEOUT_MS,
        );
        const multicall = new Multicall({
          ethersProvider: provider,
          tryAggregate: true,
        });
        const { results } = await multicall.call(contractCallContext);

        for (const symbol of Object.keys(results)) {
          const [decimals, latestRoundData] =
            results[symbol].callsReturnContext;
          if (!decimals?.success || !latestRoundData?.success) {
            continue;
          }
          const price = ethers.utils.formatUnits(
            latestRoundData.returnValues[1].hex,
            decimals.returnValues[0],
          );
          if (!(+price > 0)) {
            continue;
          }
          const cacheData: CachePrice = { symbol, price };
          await this.cacheService.setCache(
            `symbol-${symbol}-price`,
            cacheData,
            CacheExpiredSeconds,
          );
          this.logger.debug(`${symbol} = ${price}`);
        }
        return;
      } catch (err) {
        lastError = err;
      }
    }
    throw lastError;
  }

  async getSymbolPrice(symbol: string): Promise<CachePrice> | null {
    return await this.cacheService.getCache(
      `symbol-${symbol.toUpperCase()}-price`,
    );
  }

  async getCachePriceByChainId(chainId: ChainId) {
    if (+chainId !== ActiveChainConfig.id) {
      return { tokenPrice: { price: '0' } };
    }
    const cache = await this.getSymbolPrice(`${this.nativeSymbol}USD`);
    return { tokenPrice: { price: cache ? cache.price : '0' } };
  }
}
