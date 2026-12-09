import {
  BaseNftApi,
  Contract,
  Nft,
  NFT_API_NFT_LIMIT,
  NftsResp,
  OnNFTThirdPageFetched,
  Owner,
} from '@/core/third-party-api/gateway/gateway.interface';
import { Injectable, Logger } from '@nestjs/common';
import { HttpService } from '@nestjs/axios';
import {
  PROVIDER_429_ATTEMPTS,
  PROVIDER_REQUEST_TIMEOUT_MS,
} from '@/core/clients/http-clients';
import { ConfigurationService } from '@/configuration';
import { LOG_TYPE, LogService } from '@/core/log/log.service';
import {
  nextPageSize,
  providerGet,
  requireChain,
} from '@/core/third-party-api/gateway/provider-fetch';
import { Env } from '@/core/third-party-api/moralis/constants';

@Injectable()
export class NftscanNftApiService extends BaseNftApi {
  static DEFAULT_LIMIT = 100; // 每页最大值
  private readonly apiKey: string;
  constructor(
    private readonly httpService: HttpService,
    private readonly configService: ConfigurationService,
    private readonly logService: LogService,
  ) {
    super({ logger: new Logger(NftscanNftApiService.name) });
    this.apiKey = this.configService.get(Env.NFTSCAN_API_KEY);
  }

  /** NFTScan is optional: usable only with NFTSCAN_API_KEY on a chain it serves. */
  supports(chainId: number) {
    return !!this.apiKey && !!this._getChainStr(chainId);
  }

  /** wait between two attempts after a 429 (tests set 0) */
  protected retryDelayMs = 1000;

  /**
   * GET an NFTScan URL (key in a header). Review 6, X12: throws on any
   * failure (providerGet) instead of returning null / undefined, which the
   * callers dereferenced (`res['data']`: TypeError).
   */
  async _fetch(url: string) {
    this.logger.debug(`url ${url.split('?')[0]}`);
    return providerGet(this.httpService, url, {
      provider: 'NFTScan',
      // review 8, A1: per-attempt timeout and 429 attempts (core/clients)
      attempts: PROVIDER_429_ATTEMPTS,
      timeoutMs: PROVIDER_REQUEST_TIMEOUT_MS,
      retryDelayMs: this.retryDelayMs,
      headers: () => ({ 'X-API-KEY': this.apiKey }),
    });
  }

  /**
   * https://<chain>.nftscan.com, or NFTSCAN_URL when set (a test server, a
   * proxy); a clear error for a chain NFTScan does not serve.
   */
  private baseUrl(chainId: number) {
    const chain = requireChain('NFTScan', chainId, this._getChainStr(chainId));
    const override = this.configService.get(Env.NFTSCAN_URL);
    return override ? `${override}`.replace(/\/+$/, '') : `https://${chain}.nftscan.com`;
  }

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
      limit = NftscanNftApiService.DEFAULT_LIMIT,
      cursor = '',
      nftLimit = NFT_API_NFT_LIMIT,
      onPage,
    } = params;
    this.logService.log(LOG_TYPE.NFTSCAN, 'getNftsByContract', {
      contractAddress,
      chainId,
    });

    const base = this.baseUrl(chainId);
    let totalCount = 0;
    let newCursor = cursor;
    const nfts: Nft[] = [];
    // review 6, X12: at most nftLimit NFTs (the last page asks for the rest)
    for (;;) {
      const pageSize = nextPageSize(limit, nftLimit, nfts.length);
      if (pageSize === 0) break;
      const query = {
        show_attribute: 'false',
        limit: pageSize.toString(),
        sort_field: '',
        cursor: newCursor,
        sort_direction: '',
      };
      const url = `${base}/api/v2/assets/${encodeURIComponent(contractAddress)}?${new URLSearchParams(query)}`;

      const res = await this._fetch(url);
      totalCount = res?.data?.total ?? totalCount;
      newCursor = res?.data?.next ?? '';

      const temp: Nft[] = (res?.data?.content ?? []).map((item) => this._parseNft(item));
      nfts.push(...temp);
      try {
        await onPage?.(newCursor, temp);
      } catch (e) {
        this.logger.error(`onPage error. ${e}`);
      }
      if (!newCursor || temp.length === 0) break;
    }
    return {
      total: totalCount,
      cursor: '',
      result: nfts,
    };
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
      limit = NftscanNftApiService.DEFAULT_LIMIT,
      cursor = '',
      nftLimit = NFT_API_NFT_LIMIT,
      onPage,
    } = params;
    this.logService.log(LOG_TYPE.NFTSCAN, 'getNftsByOwner', {
      ownerAddress,
      chainId,
    });

    // await this.autoSwitchApiKey(1);
    const query = { erc_type: '', show_attribute: 'false', sort_direction: '' };
    const url = `${this.baseUrl(chainId)}/api/v2/account/own/all/${encodeURIComponent(ownerAddress)}?${new URLSearchParams(query)}`;
    const res = await this._fetch(url);
    // review 8, Z14: this endpoint answers every NFT of the owner at once;
    // at most nftLimit of them are used (as found: all, past the 500-NFT cap
    // of PUT assets/fetch)
    const items: Nft[] = [];
    for (const collection of res?.data ?? []) {
      if (items.length >= nftLimit) break;
      items.push(...this._parseNftsFromCollection(collection));
    }
    items.splice(nftLimit);
    try {
      await onPage?.('', items);
    } catch (e) {
      this.logger.error(`onPage ${cursor} error. ${e}`);
    }
    return {
      total: items.length,
      cursor: '',
      result: items,
    };
  }

  _getChainStr(chainId: number) {
    if (chainId == 5000) {
      return 'mantleapi';
    }
  }

  _parseNft(item, symbol?: string): Nft {
    const owner: Owner = {
      ownerAddress: item['owner'],
      amount: item['amount'],
    };
    const contract: Contract = {
      contractAddress: item['contract_address'],
      name: item['contract_name'],
      symbol: undefined,
      contractType: this.parseContractType(item['erc_type']),
    };
    let metadata = undefined;
    if (item['metadata_json']) {
      try {
        metadata = JSON.parse(item['metadata_json']);
      } catch (e) {}
    }
    const nft: Nft = {
      tokenId: item['token_id'],
      tokenUri: item['token_uri'],
      contract: contract,
      owner: owner,
      metadata: metadata,
      totalAmount: item['amount'],
      isSpam: false,
    };
    return nft;
  }

  _parseNftsFromCollection(collection): Nft[] {
    const symbol = collection['symbol'];
    const result: Nft[] = [];
    if (collection['assets']) {
      for (const item of collection['assets']) {
        result.push(this._parseNft(item, symbol));
      }
    }
    return result;
  }
}
