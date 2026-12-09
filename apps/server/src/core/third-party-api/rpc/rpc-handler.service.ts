import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigurationService } from '@/configuration';
import { CWLogService } from '@/core/third-party-api/cloudwatch-log/cw-log.service';
import { ethers } from 'ethers';
import { ethers as ethersV6 } from 'ethers-v6';
import {
  createEthersProvider,
  createEthersV6Provider,
  createViemClient,
  type ViemPublicClient,
} from '@/core/clients/rpc-clients';
import { SupportedChains } from '@/microservice/event-poller/constants';
import { Chain, ChainMap } from '@/common/libs/libs.service';
import { ChainUtil } from '@/common/utils/chain.util';
import { withTimeout } from '@/common/utils/utils.pure';
import { TransientError } from '@/common/utils/poller-retry';
import { isContractRevert } from '@/common/errors/infrastructure-errors';
import { RpcEnd } from '@/core/third-party-api/rpc/interfaces';
import { CacheService } from '@/common/cache';
import { ActiveChainConfig } from '@/common/utils/chain.config';

@Injectable()
export class RpcHandlerService {
  private publicRpcMaps = new Map<number, string[]>(); // RpcEnd.public: public rpc node 优先在前
  private mainRpcMaps = new Map<number, string[]>(); // RpcEnd.default: main rpc node 优先在前
  private eventPollerRpcMaps = new Map<number, string[]>(); // RpcEnd.event: event rpc node 优先
  private rpcIndexMap = new Map<string, number>(); // rpcEnd_chainId -> rpcUrl

  protected readonly logger = new Logger(RpcHandlerService.name);

  static RPC_COUNTER_KEYS = 'counter:rpc:keys';
  static RPC_COUNTER_START = 'counter:rpc:start_time';

  constructor(
    private readonly configService: ConfigurationService,
    private cwLogService: CWLogService,
    private cacheService: CacheService,
  ) {
    this.logger.debug('constructor');
    this.logger.debug('constructor');

    const chainId = ActiveChainConfig.id;
    const mainUrls = ActiveChainConfig.rpc.main;
    const eventPollerUrls = ActiveChainConfig.rpc.eventPoller;
    const publicUrls = ActiveChainConfig.rpc.backup;

    this.mainRpcMaps.set(chainId, [...mainUrls, ...publicUrls]);
    this.publicRpcMaps.set(chainId, [...publicUrls, ...mainUrls]);
    this.eventPollerRpcMaps.set(chainId, [...eventPollerUrls, ...publicUrls]);
  }

  getRpcUrl(chainId: number, rpcEnd = RpcEnd.default) {
    chainId = +chainId;
    const rpcIndex = this._getRpcIndex(chainId, rpcEnd);

    let rpcUrls = [];
    if (rpcEnd === RpcEnd.public) {
      rpcUrls = this.publicRpcMaps.get(chainId);
    } else if (rpcEnd === RpcEnd.event) {
      rpcUrls = this.eventPollerRpcMaps.get(chainId);
    } else {
      rpcUrls = this.mainRpcMaps.get(chainId);
    }
    const rpcUrl =
      rpcUrls[((rpcIndex % rpcUrls.length) + rpcUrls.length) % rpcUrls.length];
    // console.log(`getRpcUrl ${rpcEnd} ${chainId} ${rpcUrl} ${rpcIndex}`);
    return rpcUrl;
  }

  resetRpcIndex(chainId: number, rpcEnd = RpcEnd.default) {
    this._setRpcIndex(chainId, 0, rpcEnd);
  }

  createStaticJsonRpcProvider(
    chainId: number,
    rpcEnd = RpcEnd.default,
  ): ethers.providers.StaticJsonRpcProvider {
    const rpcUrl = this.getRpcUrl(chainId, rpcEnd);
    // this.logger.debug(`createStaticJsonRpcProvider ${rpcEnd} ${rpcUrl}`);
    // review 8, A1: request timeout and 429 attempts (core/clients)
    return createEthersProvider(rpcUrl, +chainId);
  }

  createStaticJsonRpcProviderV6(
    chainId: number,
    rpcEnd = RpcEnd.default,
  ): ethersV6.JsonRpcProvider {
    const rpcUrl = this.getRpcUrl(chainId, rpcEnd);
    // this.logger.debug(`createStaticJsonRpcProvider ${rpcEnd} ${rpcUrl}`);
    return createEthersV6Provider(rpcUrl, +chainId);
  }

  /** viem public client on the current endpoint (review 8, A1: core/clients) */
  createViemPublicClient(
    chainId: number,
    rpcEnd = RpcEnd.default,
  ): ViemPublicClient {
    return createViemClient(this.getRpcUrl(chainId, rpcEnd), +chainId);
  }

  switchRpcIndex(chainId: number, rpcEnd = RpcEnd.default) {
    this.logger.debug(`switchRpcIndex ${chainId}`);
    chainId = +chainId;
    const rpcIndex = this._getRpcIndex(chainId, rpcEnd);
    this._setRpcIndex(chainId, rpcIndex + 1, rpcEnd);
    // the endpoint by its position only: its URL may carry a provider key
    // (review 4 U21; the logger would cut it to its host anyway)
    this.logger.log(
      `switchRpcIndex chainId ${chainId} index ${rpcEnd} ${rpcIndex + 1}`,
    );
  }

  _getRpcIndex(chainId: number, rpcEnd: RpcEnd) {
    return this.rpcIndexMap.get(`${rpcEnd}_${chainId}`) ?? 0;
  }

  _setRpcIndex(chainId: number, value: number, rpcEnd: RpcEnd) {
    return this.rpcIndexMap.set(`${rpcEnd}_${chainId}`, value);
  }

  /** Counts RPC calls per class / method in Redis. Never fails the caller. */
  incrCounter(className: string, method: string, chainId: number): void {
    this.bumpCounter(className, method, chainId).catch((err) =>
      this.logger.warn(`RPC counter not updated: ${err.message}`),
    );
  }

  private async bumpCounter(
    className: string,
    method: string,
    chainId: number,
  ) {
    const seconds = 2592000; // 30天
    const rpcCounter = `counter:rpc:${className}:${method}`;
    const counters = await this.cacheService.getCache<string[]>(
      RpcHandlerService.RPC_COUNTER_KEYS,
    );
    if (!counters || counters.indexOf(rpcCounter) === -1) {
      await this.cacheService.setCache(
        RpcHandlerService.RPC_COUNTER_KEYS,
        [...(counters || []), rpcCounter],
        seconds,
      );
    }
    const counterStr = await this.cacheService.getCache<string>(rpcCounter);
    const keyStr = `${ChainUtil.chainIdToChain(chainId)}`;
    let counterObj = {};
    if (!counterStr) {
      counterObj = {};
      counterObj[keyStr] = 1;
    } else {
      try {
        counterObj = JSON.parse(counterStr);
      } catch (e) {
        counterObj = {};
      }
      if (!counterObj[keyStr]) {
        counterObj[keyStr] = 0;
      }
      counterObj[keyStr] = counterObj[keyStr] + 1;
    }

    await this.cacheService.setCache<string>(
      rpcCounter,
      JSON.stringify(counterObj),
      seconds,
    );
  }

  async cleanCounter() {
    const counterKeys = await this.cacheService.getCache<string[]>(
      RpcHandlerService.RPC_COUNTER_KEYS,
    );
    if (counterKeys) {
      for (const counterKey of counterKeys) {
        await this.cacheService.setCache<number>(counterKey, 0);
      }
      await this.cacheService.setCache(RpcHandlerService.RPC_COUNTER_KEYS, []);
    }
    await this.cacheService.setCache(
      RpcHandlerService.RPC_COUNTER_START,
      new Date().getTime(),
      2592000,
    );
  }
}

// 注意使用這個 decorator 的 class 需要有 rpcHandlerService 這個 property，然後不可用 try catch 包住
export function RpcCall(options?: RpcCallOptions) {
  options = {
    // review 8, class A rule A1 / A3: at most RPC_CALL_ATTEMPTS tries within
    // RPC_CALL_BUDGET_MS in all (as found 6 tries of 10 s each: a route that
    // read the chain through it hung up to 60 s on a node that did not
    // answer), the endpoint switched after every failed try
    maxRetry: RPC_CALL_ATTEMPTS,
    timeout: 10,
    swapStep: 1,
    undefinedRetry: true,
    rpcEnd: RpcEnd.default,
    chainIdFn: (args) => args[0], // 告訴這個decorator如何取得chainId（原本function的chainId是第幾個傳入參數，預設是0）
    ...options,
  };
  const rpcHandlerService = Inject(RpcHandlerService);

  return (target: any, propertyKey: string, descriptor: PropertyDescriptor) => {
    rpcHandlerService(target, 'rpcHandlerService');
    const originalMethod = descriptor.value;

    descriptor.value = async function (...args: any[]) {
      const rpcHandlerService: RpcHandlerService = this.rpcHandlerService;
      const chainId = options.chainIdFn(args);
      // console.log(`RpcCall ${propertyKey} chainId ${chainId}`);
      rpcHandlerService.incrCounter(
        target.constructor.name,
        propertyKey,
        chainId,
      );
      const rpcEnd = this.rpcEnd ?? options.rpcEnd;
      if (rpcEnd === RpcEnd.public) {
        rpcHandlerService.resetRpcIndex(chainId, rpcEnd);
      }
      return await retryAsync.apply(this, [
        {
          rpcHandlerService: rpcHandlerService,
          rpcEnd: rpcEnd,
          maxRetry: options.maxRetry,
          timeout: options.timeout,
          swapStep: options.swapStep,
          undefinedRetry: options.undefinedRetry,
          chainId: chainId,
          fnName: propertyKey,
          fn: originalMethod,
          args: args,
        },
      ]);
    };
    return descriptor;
  };

  async function retryAsync(options: {
    rpcHandlerService: RpcHandlerService;
    rpcEnd: RpcEnd;
    maxRetry: number;
    swapStep: number;
    undefinedRetry: boolean;
    timeout: number;
    chainId: number;
    fnName: string;
    fn: () => any;
    args: any[];
  }) {
    let retry = options.maxRetry;
    const deadline = Date.now() + RPC_CALL_BUDGET_MS;
    // what the last try ended with: an empty answer of the node, or an error
    let last: { empty: true; value: unknown } | { empty: false; error: unknown } = {
      empty: false,
      error: new Error('no try within the budget'),
    };
    while (retry > 0) {
      const left = deadline - Date.now();
      if (left <= 0) break;
      try {
        // each try: at most its timeout and what is left of the budget
        const p = options.fn.apply(this, options.args);
        const res = await withTimeout(p, Math.min(options.timeout * 1000, left));
        if (!(options.undefinedRetry && !res)) return res;
        last = { empty: true, value: res };
      } catch (e) {
        // a revert is the contract's answer (e.g. a tokenURI that reverts):
        // as before, "nothing" - not retried, not an infrastructure error
        if (isContractRevert(e)) return undefined as any;
        last = { empty: false, error: e };
      }
      retry--;
      if (retry % options.swapStep === 0 && options.chainId != null) {
        // 根据swapStep更换rpc
        options.rpcHandlerService.switchRpcIndex(options.chainId, options.rpcEnd);
      }
    }
    // review 8, class A rule A2: an RPC that failed every try is an
    // infrastructure error (503 at the HTTP boundary, retried by a poller),
    // never "no answer" (as found: `undefined` after 6 tries of 10 s, read by
    // callers as an empty result). A node that ANSWERED with nothing keeps
    // that answer.
    if (last.empty) return last.value as any;
    throw new TransientError(
      `RPC ${options.fnName} failed ${options.maxRetry - retry} time(s) within ${RPC_CALL_BUDGET_MS} ms`,
      (last as { error?: unknown }).error,
    );
  }
}

/** review 8: the tries and the total time of one `@RpcCall` */
export const RPC_CALL_ATTEMPTS = 2;
export const RPC_CALL_BUDGET_MS = 12_000;

export interface RpcCallOptions {
  maxRetry?: number;
  undefinedRetry?: boolean; // 返回 undefined 是否retry, 默认true
  timeout?: number; // 单位秒
  swapStep?: number; // retry 切换 rpc 间隔。默认2，代表retry 2次切换rpc节点
  // 获取chainId
  chainIdFn?: (args: any[]) => number;
  rpcEnd?: RpcEnd;
}
