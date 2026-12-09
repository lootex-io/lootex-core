import { Injectable, Logger } from '@nestjs/common';
import { HttpService } from '@nestjs/axios';
import { ConfigurationService } from '@/configuration';
import { LOG_TYPE, LogService } from '@/core/log/log.service';
import { CacheService } from '@/common/cache';
import {
  DEFAULT_LIMIT,
  Env,
  MoralisQueryFormat,
} from '@/core/third-party-api/moralis/constants';
import { ChainUtil } from '@/common/utils/chain.util';
import {
  BaseNftApi,
  ContractMetadata,
  Nft,
  NFT_API_NFT_LIMIT,
  NftsResp,
  OnNFTThirdPageFetched,
} from '@/core/third-party-api/gateway/gateway.interface';
import {
  keyTag,
  nextPageSize,
  providerGet,
  requireChain,
} from '@/core/third-party-api/gateway/provider-fetch';
import { logRunDuration } from '@/common/decorator/log-run-duration.decorator';

@Injectable()
export class MoralisNftApiService extends BaseNftApi {
  static MAX_COUNT_MAIN_API_KEY = 200000000; // 默认 api key 最大使用量 200M
  private apiKey: string;
  private readonly apiBackupKey: string;
  /** wait between two pages (tests set 0) */
  protected pageDelayMs = 1000;
  /** wait between two attempts after a 429 (tests set 0) */
  protected retryDelayMs = 10_000;

  constructor(
    private readonly configService: ConfigurationService,
    protected readonly httpService: HttpService,
    protected readonly logService: LogService,
    protected readonly cacheService: CacheService,
  ) {
    super({ logger: new Logger(MoralisNftApiService.name) });

    this.apiKey = this.configService.get(Env.MORAILS_API_KEY);
    this.apiBackupKey = this.configService.get(Env.MORAILS_API_BACKUP_KEY);
    if (!this.apiBackupKey) {
      this.apiBackupKey = this.apiKey;
    }
  }

  /** Moralis is optional: usable only with MORAILS_URL + MORAILS_API_KEY on a chain it serves. */
  supports(chainId: number) {
    return (
      !!this.apiKey &&
      !!this.configService.get(Env.MORAILS_URL) &&
      !!ChainUtil.chainIdToMoralisChain(chainId)
    );
  }

  @logRunDuration(new Logger(MoralisNftApiService.name))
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
      limit = DEFAULT_LIMIT,
      cursor = '',
      nftLimit = NFT_API_NFT_LIMIT,
      onPage,
    } = params;
    this.logService.log(LOG_TYPE.MORALIS, `getNftsByContract`, {
      contractAddress,
      chainId,
    });
    const chain = this.chainOf(chainId);
    return this.paginate(
      (pageSize, pageCursor) =>
        `api/v2.2/nft/${encodeURIComponent(contractAddress)}?chain=${chain}&format=${MoralisQueryFormat.DECIMAL}&limit=${pageSize}&cursor=${encodeURIComponent(pageCursor)}`,
      { limit, nftLimit, cursor, onPage },
    );
  }

  @logRunDuration(new Logger(MoralisNftApiService.name))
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
      limit = DEFAULT_LIMIT,
      cursor = '',
      nftLimit = NFT_API_NFT_LIMIT,
      onPage,
    } = params;
    this.logService.log(LOG_TYPE.MORALIS, `getNFTsByOwner`, {
      ownerAddress,
      chainId,
    });

    const chain = this.chainOf(chainId);
    return this.paginate(
      (pageSize, pageCursor) =>
        `api/v2.2/${encodeURIComponent(ownerAddress)}/nft?chain=${chain}&format=${MoralisQueryFormat.DECIMAL}&limit=${pageSize}&cursor=${encodeURIComponent(pageCursor)}`,
      { limit, nftLimit, cursor, onPage },
    );
  }

  /**
   * Review 6, X12: pages of NFTs, flat (as found the contract variant pushed
   * each page as ONE item: `result` was an array of arrays and `nftLimit`
   * counted pages, 100x the intended bound). At most `nftLimit` NFTs: the
   * last page asks for what is left.
   */
  private async paginate(
    pathOf: (pageSize: number, cursor: string) => string,
    params: { limit: number; nftLimit: number; cursor: string; onPage?: OnNFTThirdPageFetched },
  ): Promise<NftsResp> {
    const { limit, nftLimit, onPage } = params;
    const items: Nft[] = [];
    let cursor = params.cursor;
    for (;;) {
      const pageSize = nextPageSize(limit, nftLimit, items.length);
      if (pageSize === 0) break;
      const page = await this.get(pathOf(pageSize, cursor));
      const nfts: Nft[] = (page?.result ?? []).map((e) => this._parseNft(e));
      items.push(...nfts);
      try {
        await onPage?.(cursor, nfts);
      } catch (e) {
        this.logger.error(`onPage error. ${e}`);
      }
      cursor = page?.cursor ?? '';
      if (nfts.length === 0 || !cursor || nfts.length < pageSize) break;
      if (this.pageDelayMs) {
        await new Promise((resolve) => setTimeout(resolve, this.pageDelayMs));
      }
    }
    return { total: items.length, cursor, result: items };
  }

  /** the Moralis name of the chain, or a clear error */
  private chainOf(chainId: number): string {
    return requireChain('Moralis', chainId, ChainUtil.chainIdToMoralisChain(chainId));
  }

  async getCollectionStats(params: {
    chainId: number;
    contractAddress: string;
  }) {
    const { chainId, contractAddress } = params;
    this.logService.log(LOG_TYPE.MORALIS, `getCollectionStats`, {
      contractAddress,
      chainId,
    });

    const chain = this.chainOf(chainId);
    const urlTemplate = `api/v2.2/nft/${contractAddress}/stats?chain=${chain}`;
    const res = await this.get(urlTemplate);
    return res;
  }

  @logRunDuration(new Logger(MoralisNftApiService.name))
  async getSupplyByContract(params: {
    chainId: number;
    contractAddress: string;
  }): Promise<number> {
    try {
      const { chainId, contractAddress } = params;
      this.logService.log(LOG_TYPE.MORALIS, `getSupplyByContract`, {
        contractAddress,
        chainId,
      });
      const chain = this.chainOf(chainId);
      const collectionStatusUrlTemplate = `api/v2.2/nft/${contractAddress}/stats?chain=${chain}&format=${MoralisQueryFormat.DECIMAL}`;
      const res = await this.get(collectionStatusUrlTemplate);
      return res?.total_tokens;
    } catch (e) {
      return 0;
    }
  }

  @logRunDuration(new Logger(MoralisNftApiService.name))
  async getContractMetadata(params: {
    chainId: number;
    contractAddress: string;
  }): Promise<ContractMetadata | undefined> {
    const { chainId, contractAddress } = params;
    this.logService.log(LOG_TYPE.MORALIS, `getContractMetadata`, {
      contractAddress,
      chainId,
    });
    const chain = this.chainOf(chainId);
    const collectionStatusUrlTemplate = `api/v2.2/nft/${contractAddress}/metadata?chain=${chain}`;
    const contract = await this.get(collectionStatusUrlTemplate);
    return {
      contractAddress: contract.token_address,
      name: contract.name,
      symbol: contract.symbol,
      contractType: contract.contract_type,
      syncedAt: contract.synced_at,
      possibleSpam: contract.possible_spam,
      verifiedCollection: contract.verified_collection,
    };
  }

  @logRunDuration(new Logger(MoralisNftApiService.name))
  async getNftTotalOwnersNumber(params: {
    chainId: number;
    contractAddress: string;
    tokenId: string;
  }): Promise<string> {
    const { chainId, contractAddress, tokenId } = params;
    this.logService.log(LOG_TYPE.MORALIS, `getTokenIdTotalOwners`, {
      contractAddress,
      chainId,
      tokenId,
    });
    const chain = this.chainOf(chainId);
    try {
      const tokenIdStatusUrlTemplate = `api/v2.2/nft/${contractAddress}/${tokenId}/stats?chain=${chain}`;
      const res = await this.get(tokenIdStatusUrlTemplate);
      return res?.owners.current;
    } catch (e) {
      this.logger.debug(`getNftTotalOwnersNumber ${e.message}`);
      return '1';
    }
  }

  _parseNft(item: any): Nft {
    const metadata = item.metadata;
    return {
      tokenId: item.token_id,
      contract: {
        contractAddress: item.token_address,
        name: item.name,
        symbol: item.symbol,
        contractType: this.parseContractType(item.contract_type),
      },
      owner: { ownerAddress: item.owner_of, amount: item?.amount },
      tokenUri: item.token_uri,
      metadata:
        typeof metadata == 'string' && metadata.length !== 0
          ? JSON.parse(metadata)
          : metadata,
      totalAmount: item.amount,
      isSpam: item.possible_spam,
    };
  }

  /**
   * 根据积分使用量来切换api key. Review 6, X12: the usage counter is kept
   * under a digest of the key (keyTag), never the key itself: Redis key
   * names show in MONITOR, SCAN, slow logs and memory reports.
   */
  async autoSwitchApiKey(credit: number = 1) {
    let _apiKey = this.apiKey;
    const now = new Date();
    const generateCacheKey = (key: string) =>
      `moralis_used_count:${keyTag(key)}_${now.getFullYear()}_${now.getMonth() + 1}`;
    // check and auto switch api key
    let cacheKey = generateCacheKey(_apiKey);
    let count = (await this.cacheService.getCache<number>(cacheKey)) ?? 0;
    if (
      count > MoralisNftApiService.MAX_COUNT_MAIN_API_KEY &&
      this.apiBackupKey &&
      this.apiBackupKey.length > 0
    ) {
      _apiKey = this.apiBackupKey;
      cacheKey = generateCacheKey(_apiKey);
      count = (await this.cacheService.getCache<number>(cacheKey)) ?? 0;
    }
    count = count + credit;
    // cache data for 100 days
    await this.cacheService.setCache(cacheKey, count, 100 * 86400);
    this.apiKey = _apiKey;
  }

  /**
   * GET `${MORAILS_URL}/${path}` (MORAILS_URL is the host, e.g.
   * https://deep-index.moralis.io; paths start with api/v2.2/). Throws on
   * any failure (providerGet); a 429 is retried with the backup key.
   */
  async get(path: string, timeout = 60000, credit = 5) {
    await this.autoSwitchApiKey(credit);
    const base = `${this.configService.get(Env.MORAILS_URL) ?? ''}`.replace(/\/+$/, '');
    this.logger.debug(`get ${path.split('?')[0]}`);
    return providerGet(this.httpService, `${base}/${path}`, {
      provider: 'Moralis',
      timeoutMs: timeout,
      retryDelayMs: this.retryDelayMs,
      headers: (attempt) => ({
        'X-API-Key': attempt === 1 ? this.apiKey : this.apiBackupKey,
      }),
    });
  }
}
