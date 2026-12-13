import { env } from '@/configuration/env';
import { Injectable, Logger } from '@nestjs/common';
import { RpcService } from '../rpc/rpc.service';
import { Priority } from './constants';
import { SupportedMethod } from '../rpc/constants';
import {
  BaseNftApi,
  ContractMetadata,
  Nft,
  NftsResp,
  OnNFTThirdPageFetched,
} from './gateway.interface';
import { ChainIdMap, ChainMap } from '@/common/libs/libs.service';
import { ChainId } from '@/common/utils/types';
import { ethers } from 'ethers';
import { RpcEnd } from '@/core/third-party-api/rpc/interfaces';
import { Cacheable } from '@/common/decorator/cacheable.decorator';
import { ActiveChainConfig } from '@/common/utils/chain.config';
import { AlchemyNftApiService } from '@/core/third-party-api/alchemy/alchemy-nft-api.service';
import { MoralisNftApiService } from '@/core/third-party-api/moralis/moralis-nft-api.service';
import { NftscanNftApiService } from '@/core/third-party-api/nftscan/nftscan-nft-api.service';
import { urlsToHost } from '@/core/exception/redact';

@Injectable()
export class GatewayService {
  private readonly logger = new Logger(GatewayService.name);

  constructor(
    private readonly nftscanNftApiService: NftscanNftApiService,
    private readonly alchemyNftApiService: AlchemyNftApiService,
    private readonly moralisNftApiService: MoralisNftApiService,
    private readonly rpcService: RpcService,
  ) {}

  /**
   * true when a third-party NFT API (Alchemy / Moralis / NFTScan) is
   * configured for this chain. Without one only direct RPC is available.
   */
  hasNftApi(chainId: ChainId | number) {
    return !!this.getNftApiService(+chainId);
  }

  /**
   * return all nft metadata of ownerAddress. Needs a third-party NFT API:
   * "everything a wallet owns" can not be answered by RPC alone. Callers
   * check hasNftApi() and fall back to getErc721TokenIdsByOwnerOnChain().
   * @returns see interface NftsResp
   */
  async getNftsByOwner(
    chainId: ChainId,
    ownerAddress: string,
    nftLimit: number,
    onPage: OnNFTThirdPageFetched,
  ) {
    this.logger.debug('getNftsByOwner');

    const nftApi = this.getNftApiService(+chainId);
    if (!nftApi) {
      throw new Error(`no NFT API configured for chain ${chainId}`);
    }

    return await nftApi.getNftsByOwner({
      chainId: +chainId,
      ownerAddress: ownerAddress,
      nftLimit: nftLimit,
      onPage: onPage,
    });
  }

  /**
   * return all nft metadata of contractAddress, from the configured NFT API
   * or, without one, by enumerating the contract on chain (ERC721Enumerable).
   * @returns see interface NftsResp
   */
  async getNftsByContract(
    chainId: ChainId,
    contractAddress: string,
    nftLimit: number,
    onPage: OnNFTThirdPageFetched,
  ): Promise<NftsResp> {
    this.logger.debug(`getNftsByContract ${chainId} ${contractAddress}`);

    const nftApi = this.getNftApiService(+chainId);
    if (!nftApi) {
      return this.getNftsByContractOnChain(
        chainId,
        contractAddress,
        nftLimit,
        onPage,
      );
    }

    return await nftApi.getNftsByContract({
      chainId: +chainId,
      contractAddress: contractAddress,
      nftLimit: nftLimit,
      onPage: onPage,
    });
  }

  /**
   * ERC721Enumerable: totalSupply() + tokenByIndex(i), then tokenURI and
   * metadata for every token. Returns an empty result for contracts that are
   * not enumerable (ERC1155, or ERC721 without the extension).
   */
  async getNftsByContractOnChain(
    chainId: ChainId,
    contractAddress: string,
    nftLimit: number,
    onPage: OnNFTThirdPageFetched,
  ): Promise<NftsResp> {
    const chain = this.getRpcChain(chainId);
    const PAGE_SIZE = 50;
    const result: Nft[] = [];

    let total = 0;
    try {
      total = Math.min(
        +(await this.rpcService.getTotalSupply(chain, contractAddress)),
        nftLimit,
      );
    } catch (err) {
      this.logger.warn(
        `getNftsByContractOnChain ${chainId}/${contractAddress} has no totalSupply(): ${urlsToHost(String(err?.message ?? err))}`,
      );
    }

    for (let start = 0; start < total; start += PAGE_SIZE) {
      const callData = [];
      for (let i = start; i < Math.min(start + PAGE_SIZE, total); i++) {
        callData.push({ method: SupportedMethod.TOKENBYINDEX, param: [i] });
      }
      const res = await this.rpcService.get(chain, [
        { contractAddress, callData, context: {} },
      ]);
      const tokenIds: string[] = (res[0]?.value || [])
        .filter((call) => call.success)
        .map((call) => ethers.BigNumber.from(call.returnValues[0]).toString());
      if (tokenIds.length === 0) {
        this.logger.warn(
          `getNftsByContractOnChain ${chainId}/${contractAddress} is not ERC721Enumerable`,
        );
        break;
      }

      const nfts = (
        await this.rpcService.getNftsByTokenIdsByContract(
          chain,
          contractAddress,
          tokenIds,
        )
      ).result;
      result.push(...nfts);
      await onPage(start / PAGE_SIZE, nfts);
    }

    return { total: result.length, cursor: '', result };
  }

  /**
   * ERC721Enumerable: balanceOf(owner) + tokenOfOwnerByIndex(owner, i).
   * Throws when the contract is not enumerable.
   */
  async getErc721TokenIdsByOwnerOnChain(
    chainId: ChainId,
    contractAddress: string,
    ownerAddress: string,
    limit: number,
  ): Promise<string[]> {
    const balance = Math.min(
      +(
        await this.rpcService.nativeGetBalanceOf(
          +chainId,
          contractAddress,
          ownerAddress,
        )
      ).toString(),
      limit,
    );
    if (!balance) {
      return [];
    }

    const callData = [];
    for (let i = 0; i < balance; i++) {
      callData.push(this.rpcService.TokenOfOwnerByIndex(ownerAddress, i));
    }
    const res = await this.rpcService.get(this.getRpcChain(chainId), [
      { contractAddress, callData, context: {} },
    ]);
    const calls = res[0]?.value || [];
    if (calls.some((call) => !call.success)) {
      throw new Error(`${contractAddress} is not ERC721Enumerable`);
    }
    return calls.map((call) =>
      ethers.BigNumber.from(call.returnValues[0]).toString(),
    );
  }

  async getOwnersByTokenOnChain(
    chainId: string,
    contractAddress: string,
    tokenId: string,
    ownerAddress?: string,
  ): Promise<{ ownerAddress: string; amount: string }[]> {
    const res = await this.rpcService.getTokenOwner(this.getRpcChain(chainId), {
      ownerAddress: ownerAddress,
      dest: [{ contractAddress: contractAddress, tokenIds: [`${tokenId}`] }],
    });
    const owners = res.map((e) => ({
      ownerAddress: e.ownerAddress?.toLowerCase(),
      amount: e.amount,
    }));
    return owners;
  }

  async getNftsByTokenIdsByContractOnChain(
    chainId: ChainId,
    contractAddress: string,
    tokenIds: string[],
  ) {
    this.logger.debug('getNftsByTokenIdsByContract');
    const res = await this.rpcService.getNftsByTokenIdsByContract(
      this.getRpcChain(chainId),
      contractAddress,
      tokenIds,
    );

    return res;
  }

  async getNftByTokenIdByContractOnChain(
    chainId: ChainId,
    contractAddress: string,
    tokenId: string,
    rpcEnd = RpcEnd.default,
    hardRefresh = false,
  ) {
    this.logger.debug('getNftByTokenIdByContract');
    const nft = await this.getRpcService(rpcEnd).getNftByTokenIdByContract(
      this.getRpcChain(chainId),
      contractAddress,
      tokenId,
      hardRefresh,
    );
    return nft;
  }

  async getContractInfoOnChain(chainId: ChainId, contractAddress: string) {
    this.logger.debug('getContractInfoOnChain');

    return await this.rpcService.getContractInfo(this.getRpcChain(chainId), [
      contractAddress,
    ]);
  }

  /** owner() on the chain now, never cached (review 8, Z4: an authorisation check reads it) */
  async getContractOwnerOnChain(
    chainId: ChainId,
    contractAddresses: string[],
    rpcEnd = RpcEnd.default,
  ) {
    this.logger.debug('getContractOwnerOnChain');

    return await this.getRpcService(rpcEnd).getContractOwner(
      this.getRpcChain(chainId),
      contractAddresses,
    );
  }

  /**
   * Number of holders of one token. Only Moralis can answer this; without it
   * the caller gets null and uses what it knows from the DB.
   */
  async getAssetTotalOwners(
    chainId: ChainId,
    contractAddress: string,
    tokenId: string,
    option?: {
      priority?: Priority;
      rpcEnd?: RpcEnd;
    },
  ): Promise<string | null> {
    this.logger.debug('getAssetTotalOwners');

    if (!this.canUseMoralis(+chainId)) {
      return null;
    }
    return await this.moralisNftApiService.getNftTotalOwnersNumber({
      chainId: +chainId,
      contractAddress: contractAddress,
      tokenId: tokenId,
    });
  }

  /**
   * Collection stats from Moralis, or null when Moralis is not configured.
   */
  @Cacheable({
    key: 'moralis-getCollectionStats',
    cacheUndefined: false,
  })
  async getCollectionStats(
    chainId: ChainId,
    contractAddress: string,
    priority = Priority.NORMAL,
  ) {
    this.logger.debug('getCollectionStats');

    if (!this.canUseMoralis(+chainId)) {
      return null;
    }
    return await this.moralisNftApiService.getCollectionStats({
      chainId: +chainId,
      contractAddress: contractAddress,
    });
  }

  async get1155BalanceOf(
    chainId: ChainId,
    contractAddress: string,
    ownerAddress: string,
    tokenId: string,
    rpcEnd = RpcEnd.default,
  ) {
    this.logger.debug(
      `getBalanceOf ${chainId} ${contractAddress} ${ownerAddress}`,
    );

    // chainId to ProviderChain; review 6, X12: a clear error for a chain
    // this server does not know (as found: a TypeError before the check)
    const chain = this.getRpcChain(chainId);

    return await this.getRpcService(rpcEnd).getErc1155BalanceOf(
      chain,
      contractAddress,
      ownerAddress,
      tokenId,
    );
  }

  /**
   * Number of tokens in a contract: Moralis when configured, otherwise the
   * contract's own totalSupply() (0 when it has none).
   */
  async getContractTotalSupply(chainId: ChainId, contractAddress: string) {
    this.logger.debug('getContractTotalSupply');

    if (this.canUseMoralis(+chainId)) {
      return this.moralisNftApiService.getSupplyByContract({
        chainId: +chainId,
        contractAddress: contractAddress,
      });
    }

    try {
      return +(await this.getOnchainTotalSupply(chainId, contractAddress)) || 0;
    } catch (err) {
      return 0;
    }
  }

  getOnchainTotalSupply(chainId: ChainId, contractAddress: string) {
    this.logger.debug('getOnchainTotalSupply');

    return this.rpcService.getTotalSupply(
      this.getRpcChain(chainId),
      contractAddress,
    );
  }

  async getContractMetadata(
    chainId: ChainId,
    contractAddress: string,
  ): Promise<ContractMetadata | undefined> {
    if (!this.canUseMoralis(+chainId)) {
      return undefined;
    }
    return this.moralisNftApiService.getContractMetadata({
      chainId: +chainId,
      contractAddress: contractAddress,
    });
  }

  async nativeGetDecimals(chainId: ChainId, contractAddress: string) {
    return this.rpcService.nativeGetDecimals(+chainId, contractAddress);
  }

  /** ERC-165: 'ERC721' / 'ERC1155', or null for anything else (S18). */
  async nativeNftInterfaceOf(chainId: ChainId, contractAddress: string) {
    return this.rpcService.nativeNftInterfaceOf(+chainId, contractAddress);
  }

  async nativeGetOwnerOf(
    chainId: ChainId,
    contractAddress: string,
    tokenId: string,
  ) {
    return this.rpcService.nativeGetOwnerOf(+chainId, contractAddress, tokenId);
  }

  async nativeGetBalanceOf(
    chainId: ChainId,
    contractAddress: string,
    ownerAddress: string,
    id: string = null,
  ): Promise<ethers.BigNumber> {
    return this.rpcService.nativeGetBalanceOf(
      +chainId,
      contractAddress,
      ownerAddress,
      id,
    );
  }

  async nativeGetERC20BalanceOf(
    chainId: ChainId,
    contractAddress: string,
    ownerAddress: string,
  ) {
    return this.rpcService.nativeGetERC20BalanceOf(
      +chainId,
      contractAddress,
      ownerAddress,
    );
  }

  async nativeGetERC20Allowance(
    chainId: ChainId,
    contractAddress: string,
    ownerAddress: string,
    spenderAddress: string,
  ) {
    return this.rpcService.nativeGetERC20Allowance(
      +chainId,
      contractAddress,
      ownerAddress,
      spenderAddress,
    );
  }

  async nativeGetERC721IsApprovedForAll(
    chainId: ChainId,
    contractAddress: string,
    ownerAddress: string,
    operatorAddress: string,
  ) {
    return this.rpcService.nativeGetERC721IsApprovedForAll(
      +chainId,
      contractAddress,
      ownerAddress,
      operatorAddress,
    );
  }

  async nativeGetERC1155IsApprovedForAll(
    chainId: ChainId,
    contractAddress: string,
    ownerAddress: string,
    operatorAddress: string,
  ) {
    return this.rpcService.nativeGetERC1155IsApprovedForAll(
      +chainId,
      contractAddress,
      ownerAddress,
      operatorAddress,
    );
  }

  async nativeGetERC1271IsValidSignature(
    chainId: ChainId,
    contractAddress: string,
    challenge: string,
    signature: string,
  ) {
    return this.rpcService.nativeGetERC1271IsValidSignature(
      +chainId,
      contractAddress,
      challenge,
      signature,
    );
  }

  private canUseMoralis(chainId: number) {
    return !env.curatedProjects() && this.moralisNftApiService.supports(chainId);
  }

  /**
   * All NFT API providers are optional. Returns the first one that has an
   * API key and serves the chain, or null (callers then use direct RPC).
   */
  getNftApiService(chainId: number): BaseNftApi | null {
    // Provider enumeration includes metadata. Curated imports must always
    // take the RPC path, which follows token URIs only on Hard Refresh.
    if (env.curatedProjects()) return null;
    return (
      [
        this.nftscanNftApiService,
        this.alchemyNftApiService,
        this.moralisNftApiService,
      ].find((nftApi) => nftApi.supports(chainId)) || null
    );
  }

  /**
   * The RPC chain of `chainId`, or `chain <id> is not supported`. Review 6,
   * X12: every on-chain read resolves its chain here (as found, four of
   * them checked `!chainId` instead of the lookup, so an unknown chain went
   * on as `undefined` into a TypeError).
   */
  getRpcChain(chainId: ChainId | string | number) {
    const chain = ChainIdMap[chainId as keyof typeof ChainIdMap];
    if (!chain || !ChainMap[chain]) {
      throw new Error(`chain ${chainId} is not supported`);
    }
    return ChainMap[chain].RPC;
  }

  getRpcService(rpcEnd = RpcEnd.default): RpcService {
    // if (rpcEnd === RpcEnd.ankr) {
    //   return this.rpcAnkrService;
    // } else {
    return this.rpcService;
    // }
  }

  // Review 8, class B: not cached. It was (120 s, "a receipt is immutable
  // once mined"), but a receipt decides state (the pollers' and GET
  // orders/sync's Seaport events, who sent an NFT) and is not immutable
  // across a reorg: GET orders/sync, open to anybody, read it at the head
  // (before EVENT_POLLER_CONFIRMATIONS) and the poller then applied the
  // cached pre-reorg logs. Guard: core/order-state/decision-reads-uncached.review8.spec.ts
  async getTransactionReceipt(
    chainId: number,
    txHash: string,
    rpcEnd = RpcEnd.default,
  ) {
    return await this.getRpcService(rpcEnd).getTransactionReceipt(
      chainId,
      txHash,
    );
  }

  async waitForTransaction(
    chainId: number,
    txHash: string,
    rpcEnd = RpcEnd.default,
    confirms = 0,
  ) {
    return await this.getRpcService(rpcEnd).waitForTransaction(
      chainId,
      txHash,
      confirms,
    );
  }

  async waitForTransactionV6(
    chainId: number,
    txHash: string,
    rpcEnd = RpcEnd.default,
    confirms = 0,
  ) {
    return await this.getRpcService(rpcEnd).waitForTransactionV6(
      chainId,
      txHash,
      confirms,
    );
  }

  /** blocks that pass in `seconds` on the configured chain (at least 1) */
  getConfirmsToWaitBlock(seconds: number) {
    return Math.max(1, Math.ceil((seconds * 1000) / ActiveChainConfig.blockTimeMs));
  }

  @Cacheable({ seconds: 10, cacheUndefined: false })
  async getTransaction(
    chainId: number,
    txHash: string,
    rpcEnd = RpcEnd.default,
  ) {
    return await this.getRpcService(rpcEnd).getTransaction(chainId, txHash);
  }

  async getBlock(
    chainId: number,
    blockHashOrNumberOrBlockTag: string | number,
    rpcEnd = RpcEnd.default,
  ) {
    return await this.getRpcService(rpcEnd).getBlock(
      chainId,
      blockHashOrNumberOrBlockTag,
    );
  }

  async getStudioContractGetClaimConditionById(
    chainId: ChainId,
    contractAddress: string,
    _conditionId: string,
    _tokenId?: string,
    rpcEnd = RpcEnd.default,
  ) {
    if (_tokenId) {
      return await this.getRpcService(
        rpcEnd,
      ).getStudioContractGetClaimConditionByIdAndTokenId(
        chainId,
        contractAddress,
        _conditionId,
        _tokenId,
      );
    }

    return await this.getRpcService(
      rpcEnd,
    ).getStudioContractGetClaimConditionById(
      chainId,
      contractAddress,
      _conditionId,
    );
  }
}
