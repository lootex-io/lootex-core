import { Injectable, Logger } from '@nestjs/common';
import { LOG_TYPE, LogService } from '@/core/log/log.service';
import { HttpService } from '@nestjs/axios';
import { PROVIDER_REQUEST_TIMEOUT_MS } from '@/core/clients/http-clients';
import { ConfigurationService } from '@/configuration';
import {
  BaseNftApi,
  Contract,
  Nft,
  NFT_API_NFT_LIMIT,
  NftsResp,
  OnNFTThirdPageFetched,
  Owner,
} from '@/core/third-party-api/gateway/gateway.interface';
import { jsonToUrlParam } from '@/common/utils/utils.pure';
import { urlsToHost } from '@/core/exception/redact';
import {
  nextPageSize,
  providerGet,
  requireChain,
} from '@/core/third-party-api/gateway/provider-fetch';

/** attempts of one Alchemy request answered 429 (rate limited) */
export const ALCHEMY_FETCH_ATTEMPTS = 5;
/** wait between two attempts after a 429 */
export const ALCHEMY_RETRY_DELAY_MS = 1000;

@Injectable()
export class AlchemyNftApiService extends BaseNftApi {
  private readonly host: string;
  private readonly apiKey: string;
  /** wait between two attempts after a 429 (tests set 0) */
  protected retryDelayMs = ALCHEMY_RETRY_DELAY_MS;
  static DEFAULT_LIMIT = 100; // 最大值
  constructor(
    private readonly httpService: HttpService,
    private readonly configService: ConfigurationService,
    private readonly logService: LogService,
  ) {
    super({ logger: new Logger(AlchemyNftApiService.name) });
    this.host = this.configService.get('ALCHEMY_URL') || 'g.alchemy.com';
    this.apiKey = this.configService.get('ALCHEMY_API_KEY');
  }

  /** Alchemy is optional: usable only with ALCHEMY_API_KEY on a chain it serves. */
  supports(chainId: number) {
    return !!this.apiKey && !!this.getAlchemyChainStr(chainId);
  }

  /**
   * GET an Alchemy NFT API URL (the key is in its path). Review 4 (W8): only
   * an HTTP 429 is retried (up to ALCHEMY_FETCH_ATTEMPTS attempts, 1 s
   * apart); any other failure, and a 429 on the last attempt, is thrown, so
   * the caller never mistakes a failure for "no NFTs". The URL is logged
   * without its path (the key).
   */
  async _fetch(url: string) {
    this.logger.debug(`url ${urlsToHost(url)}`);
    // review 6, X12: the one request path of the optional providers
    return providerGet(this.httpService, url, {
      provider: 'Alchemy',
      attempts: ALCHEMY_FETCH_ATTEMPTS,
      // review 8, A1: per-attempt timeout (core/clients)
      timeoutMs: PROVIDER_REQUEST_TIMEOUT_MS,
      retryDelayMs: this.retryDelayMs,
    });
  }

  /** https://<network>.<host>/nft/v3/<key>, or a clear error for a chain Alchemy does not serve */
  private baseUrl(chainId: number) {
    const network = requireChain('Alchemy', chainId, this.getAlchemyChainStr(chainId));
    return `https://${network}.${this.host}/nft/v3/${this.apiKey}`;
  }

  /** wait between two pages (tests set 0) */
  protected pageDelayMs = 1000;

  async getNftsByContract(params: {
    chainId: number;
    contractAddress: string;
    limit?: number;
    nftLimit?: number;
    cursor?: string;
    onPage?: OnNFTThirdPageFetched;
  }): Promise<NftsResp> {
    const {
      chainId,
      contractAddress,
      limit = AlchemyNftApiService.DEFAULT_LIMIT,
      cursor = '',
      nftLimit = NFT_API_NFT_LIMIT,
      onPage,
    } = params;
    this.logService.log(LOG_TYPE.ARCHEMY, 'getNftsByContract', {
      contractAddress,
      chainId,
    });
    const base = this.baseUrl(chainId);
    let startToken = '';
    const items: Nft[] = [];
    do {
      const query = {
        contractAddress: contractAddress,
        withMetadata: true,
        limit: nextPageSize(limit, nftLimit, items.length),
        tokenUriTimeoutInMs: 0,
        startToken: startToken,
      };
      const url = `${base}/getNFTsForContract?${jsonToUrlParam(query)}`;
      const res = await this._fetch(url);
      if (res?.nfts) {
        const tmp: Nft[] = res.nfts.map((e) => {
          return this._parseNft(e);
        });
        items.push(...tmp);
        try {
          await onPage?.(startToken, tmp);
        } catch (e) {
          this.logger.error(`onPage ${cursor} error. ${e}`);
        }
      }
      if (
        res?.pageKey &&
        res.pageKey !== '' &&
        res.nfts &&
        res.nfts.length > 0
      ) {
        startToken = res.pageKey;
      } else {
        break;
      }
      if (this.pageDelayMs) {
        await new Promise((resolve) => setTimeout(resolve, this.pageDelayMs));
      }
    } while (items.length < nftLimit);
    const result = {
      total: items.length,
      cursor: startToken,
      result: items,
    };
    return Promise.resolve(result);
  }

  async getNftsByOwner(params: {
    chainId: number;
    ownerAddress: string;
    limit?: number;
    cursor?: string;
    nftLimit?: number;
    onPage?: OnNFTThirdPageFetched;
  }): Promise<NftsResp> {
    const {
      chainId,
      ownerAddress,
      limit = AlchemyNftApiService.DEFAULT_LIMIT,
      cursor = '',
      nftLimit = NFT_API_NFT_LIMIT,
      onPage,
    } = params;
    this.logService.log(LOG_TYPE.ARCHEMY, 'getNftsByOwner', {
      ownerAddress,
      chainId,
    });

    const base = this.baseUrl(chainId);
    const nfts: Nft[] = [];
    let pageKey: string = cursor;

    do {
      const query = {
        owner: ownerAddress,
        withMetadata: true,
        pageSize: nextPageSize(limit, nftLimit, nfts.length),
        pageKey: pageKey,
      };
      const url = `${base}/getNFTsForOwner?${jsonToUrlParam(query)}`;
      const res = await this._fetch(url);
      if (res?.ownedNfts) {
        const tmp: Nft[] = res.ownedNfts.map((e) => {
          return this._parseNft(e);
        });
        nfts.push(...tmp);
        try {
          await onPage?.(pageKey, tmp);
        } catch (e) {
          this.logger.error(`onPage ${cursor} error. ${e}`);
        }
      }
      if (res?.pageKey && res.pageKey !== '' && res.totalCount !== 0) {
        pageKey = res.pageKey;
      } else {
        break;
      }
      if (this.pageDelayMs) {
        await new Promise((resolve) => setTimeout(resolve, this.pageDelayMs));
      }
    } while (nfts.length < nftLimit);
    return {
      total: nfts.length,
      cursor: '',
      result: nfts,
    };
  }

  getAlchemyChainStr(chainId: number) {
    if (chainId == 1946) {
      return 'soneium-minato';
    } else if (chainId == 137) {
      return 'polygon-mainnet';
    } else if (chainId == 1) {
      return 'eth-mainnet';
    } else if (chainId == 8453) {
      return 'base-mainnet';
    } else if (chainId == 43114) {
      return 'avax-mainnet';
    } else if (chainId == 1868) {
      return 'soneium-mainnet';
    }
    return '';
  }

  _parseNft(item): Nft {
    const owner: Owner = {
      ownerAddress: null,
      amount: item?.balance,
    };
    let contract: Contract = null;
    if (item.contract) {
      contract = {
        contractAddress: item.contract.address.toLowerCase(),
        name: item.contract.name,
        symbol: item.contract.symbol,
        contractType: this.parseContractType(`${item.contract.tokenType}`),
      };
    }

    return {
      tokenId: item.tokenId,
      contract: contract,
      owner: owner,
      tokenUri: item.tokenUri,
      metadata: item.raw?.metadata,
      totalAmount: item.balance,
      isSpam: false,
    };
  }
}
