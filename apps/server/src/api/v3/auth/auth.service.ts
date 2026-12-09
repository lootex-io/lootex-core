import * as crypto from 'crypto';
import { ethers } from 'ethers';
import { getAddress } from 'viem';
import {
  createSiweMessage,
  parseSiweMessage,
  validateSiweMessage,
} from 'viem/siwe';
import {
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { InjectModel } from '@nestjs/sequelize';
import { Sequelize, Transaction } from 'sequelize';
import { CacheService } from '@/common/cache';
import { asStateStoreError } from '@/common/cache/redis-errors';
import {
  InfrastructureUnavailableError,
  isInfrastructureError,
  isRpcUnreachable,
} from '@/common/errors/infrastructure-errors';
import { ConfigurationService } from '@/configuration/configuration.service';
import { appOrigin, toOrigin } from '@/configuration/app-origin';
import { AUTH_CHALLENGE_CACHE_KEY_TEMPLATE } from '@/common/utils/constants';
import { ActiveChainConfig } from '@/common/utils/chain.config';
import { ChainId } from '@/common/utils/types';
import { Account } from '@/model/entities/account.entity';
import { Wallet } from '@/model/entities/wallet.entity';
import { BlockStatus } from '@/model/entities/constant-model';
import { ProviderTokens } from '@/model/providers';
import { GatewayService } from '@/core/third-party-api/gateway/gateway.service';
import { AccountAuthBaseDto } from './auth.dto';
import {
  AuthSupportedChainFamily,
  AuthSupportedWalletTransport,
  ERC1271_MATCH_VALUE,
  LootexJwtPayload,
} from './auth.interface';

const CHALLENGE_TTL_SECONDS = 180;

/**
 * Review 8 Z12: a GLOBAL cap on live sign-in challenges in the state store
 * (noeviction: what anonymous callers put there must be bounded by
 * construction, not only per client address). Implementer's choice: 50,000
 * live challenges (~0.8 KB each with the key: ~40 MB, about a sixth of the
 * default REDIS_MAXMEMORY of 256 MB). Counted per CHALLENGE_TTL_SECONDS
 * window (`<CHALLENGE_COUNT_KEY>:<window>`, TTL two windows): a live
 * challenge was issued in the current or the previous window, so their sum
 * bounds the live ones. Past the cap: 503 with Retry-After (until the older
 * window ends), nothing stored.
 */
export const MAX_LIVE_CHALLENGES = 50_000;
export const CHALLENGE_COUNT_KEY = 'LOOTEX_ID_CHALLENGE_COUNT';

/** 503 + Retry-After: too many live sign-in challenges (Z12) */
export class ChallengeCapacityError extends ServiceUnavailableException {
  constructor(readonly retryAfterSeconds: number) {
    super('Too many sign-in requests right now; try again shortly');
  }
}
const DEFAULT_APP_NAME = 'NFT Marketplace';
const NONCE_FORMAT = /^[a-f0-9]{32}$/;
const MAX_MESSAGE_LENGTH = 2000;

export type IssuedChallenge = { challenge: string; nonce: string };

export type ChallengeVerification =
  | { ok: true; transport: AuthSupportedWalletTransport }
  | { ok: false; reason: string };

/**
 * Why a signed EIP-4361 message does not fit this server, or null when it
 * does: domain = host of APP_URL, URI on the origin of APP_URL, chain id =
 * the configured chain, the address that signs in, version 1, a nonce of the
 * server's format, issued and not yet expired.
 */
export const siweMessageProblem = (
  message: string,
  expected: {
    address: string;
    domain: string;
    origin: string;
    chainId: number;
    now: Date;
  },
): string | null => {
  if (typeof message !== 'string' || message.length > MAX_MESSAGE_LENGTH) {
    return 'message missing or too long';
  }
  const parsed = parseSiweMessage(message);
  if (!parsed.domain || !parsed.address || !parsed.nonce || !parsed.uri) {
    return 'not an EIP-4361 message';
  }
  if (parsed.domain !== expected.domain) {
    return `domain ${parsed.domain} is not ${expected.domain}`;
  }
  if (toOrigin(parsed.uri) !== expected.origin) {
    return `URI ${parsed.uri} is not on ${expected.origin}`;
  }
  if (parsed.chainId !== expected.chainId) {
    return `chain id ${parsed.chainId} is not ${expected.chainId}`;
  }
  if (parsed.version !== '1') {
    return 'unsupported version';
  }
  if (!NONCE_FORMAT.test(parsed.nonce)) {
    return 'malformed nonce';
  }
  if (!parsed.issuedAt || !parsed.expirationTime) {
    return 'issuedAt and expirationTime are required';
  }
  if (
    !validateSiweMessage({
      message: parsed,
      address: expected.address as `0x${string}`,
      domain: expected.domain,
      time: expected.now,
    })
  ) {
    return 'address mismatch, expired or not yet valid';
  }
  return null;
};

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    @InjectModel(Account)
    private readonly accountRepository: typeof Account,

    @InjectModel(Wallet)
    private readonly walletsRepository: typeof Wallet,

    @Inject(ProviderTokens.Sequelize)
    private readonly sequelizeInstance: Sequelize,

    private readonly cacheService: CacheService,

    private readonly configurationService: ConfigurationService,

    private readonly jwtService: JwtService,

    private readonly gatewayService: GatewayService,
  ) {}

  /**
   * Challenges are keyed by their nonce, not by the address: anybody may ask
   * for a challenge for any address, and that never touches another pending
   * one (S10c in specs/AuthChallenge.tla).
   */
  private getChallengeCacheKey(nonce: string): string {
    return AUTH_CHALLENGE_CACHE_KEY_TEMPLATE.replace(
      '%c',
      AuthSupportedChainFamily.ETH,
    ).replace('%a', `nonce:${nonce}`);
  }

  /**
   * @function generateOneTimeChallengeByAddress
   * @description builds the EIP-4361 (Sign-In with Ethereum) message for an
   *              address: bound to the frontend's domain and origin (APP_URL),
   *              the configured chain, a CSPRNG nonce, and valid for
   *              CHALLENGE_TTL_SECONDS
   */
  generateOneTimeChallengeByAddress(
    address: string,
    now: Date = new Date(),
  ): IssuedChallenge {
    const nonce = crypto.randomBytes(16).toString('hex');
    const app = appOrigin();
    const appName =
      this.configurationService.get('APP_NAME') || DEFAULT_APP_NAME;
    const challenge = createSiweMessage({
      address: getAddress(address),
      chainId: ActiveChainConfig.id,
      domain: app.host,
      uri: app.origin,
      version: '1',
      nonce,
      issuedAt: now,
      expirationTime: new Date(now.getTime() + CHALLENGE_TTL_SECONDS * 1000),
      statement: `Sign in to ${appName.replace(/\n/g, ' ')}. This request will not trigger any blockchain transaction or cost any gas fees.`,
    });
    return { challenge, nonce };
  }

  /**
   * @async
   * @function getOneTimeChallenge
   * @summary gives a challenge and stores it under its nonce for
   *          CHALLENGE_TTL_SECONDS
   */
  async getOneTimeChallenge(address: string): Promise<IssuedChallenge> {
    const issued = this.generateOneTimeChallengeByAddress(address);
    await this.admitChallenge();
    // review 7, Y1: a challenge that could not be stored must not be handed
    // out (the sign-in would fail as "unknown challenge"): a state-store
    // failure is a 503 with Retry-After (StateStoreUnavailableError)
    await this.cacheService.putState(
      this.getChallengeCacheKey(issued.nonce),
      issued.challenge,
      CHALLENGE_TTL_SECONDS,
    );
    return issued;
  }

  /** in-process counts when the state store is the in-memory one (tests, a single dev process) */
  private readonly localChallengeCounts = new Map<number, number>();

  /**
   * Review 8 Z12: counts one more live challenge, or throws
   * ChallengeCapacityError (503) past MAX_LIVE_CHALLENGES. A state-store
   * failure is StateStoreUnavailableError (503), as for the challenge itself.
   */
  async admitChallenge(now: number = Date.now()): Promise<void> {
    const seconds = now / 1000;
    const window = Math.floor(seconds / CHALLENGE_TTL_SECONDS);
    const current = `${CHALLENGE_COUNT_KEY}:${window}`;
    const previous = `${CHALLENGE_COUNT_KEY}:${window - 1}`;
    // (a test double of CacheService may have no Redis client)
    const redis = this.cacheService.redisClient?.() as
      | { mget(...keys: string[]): Promise<(string | null)[]>; multi(): any }
      | undefined;
    let live: number;
    try {
      if (redis) {
        const [a, b] = await redis.mget(current, previous);
        live = Number(a ?? 0) + Number(b ?? 0);
      } else {
        live =
          (this.localChallengeCounts.get(window) ?? 0) +
          (this.localChallengeCounts.get(window - 1) ?? 0);
      }
    } catch (error) {
      throw asStateStoreError('get challenge count', error);
    }
    if (live >= MAX_LIVE_CHALLENGES) {
      this.logger.warn(`sign-in challenges: ${live} live, cap ${MAX_LIVE_CHALLENGES} reached; 503`);
      throw new ChallengeCapacityError(
        Math.max(1, Math.ceil((window + 1) * CHALLENGE_TTL_SECONDS - seconds)),
      );
    }
    try {
      if (redis) {
        const results = await redis
          .multi()
          .incr(current)
          .expire(current, 2 * CHALLENGE_TTL_SECONDS)
          .exec();
        const failed = Array.isArray(results)
          ? results.find(([error]: [unknown]) => error)
          : [new Error(`MULTI INCR+EXPIRE answered ${results}`)];
        if (failed) throw failed[0];
      } else {
        this.localChallengeCounts.set(window, (this.localChallengeCounts.get(window) ?? 0) + 1);
        this.localChallengeCounts.delete(window - 2);
      }
    } catch (error) {
      throw asStateStoreError('count challenge', error);
    }
  }

  /**
   * @function verifyChallengeSignatureEoa
   * @description ecrecover check of an EIP-191 personal_sign signature
   */
  verifyChallengeSignatureEoa(
    address: string,
    challenge: string,
    signature: string,
  ): boolean {
    try {
      return (
        ethers.utils.verifyMessage(challenge, signature).toLowerCase() ===
        address.toLowerCase()
      );
    } catch (e) {
      return false;
    }
  }

  /**
   * @async
   * @function verifyChallengeSignatureErc1271
   * @description asks the contract wallet on the active chain whether the
   *              signature is valid. The gateway hashes its input with
   *              keccak256(utf8), so the EIP-191 prefixed message is passed to
   *              obtain the personal_sign digest; the bare keccak256 of the
   *              challenge is tried second.
   */
  async verifyChallengeSignatureErc1271(
    address: string,
    challenge: string,
    signature: string,
  ): Promise<boolean> {
    const chainId = ActiveChainConfig.id.toString() as ChainId;
    const eip191Message = `\x19Ethereum Signed Message:\n${
      ethers.utils.toUtf8Bytes(challenge).length
    }${challenge}`;

    for (const message of [eip191Message, challenge]) {
      try {
        const result =
          await this.gatewayService.nativeGetERC1271IsValidSignature(
            chainId,
            address,
            message,
            signature,
          );
        if (result === ERC1271_MATCH_VALUE) {
          return true;
        }
      } catch (e) {
        // review 8 A2: an RPC endpoint that failed is not "invalid
        // signature" (503, the wallet retries); as found it was
        if (isInfrastructureError(e) || isRpcUnreachable(e)) {
          throw e instanceof HttpException ? e : new InfrastructureUnavailableError('ERC-1271 isValidSignature', e);
        }
        // not a contract, or the contract rejected the signature
      }
    }
    return false;
  }

  /**
   * @async
   * @function verifyOneTimeChallengeEth
   * @description checks the signed EIP-4361 message against this server
   *              (siweMessageProblem), requires it to be exactly the pending
   *              challenge stored under its nonce, verifies the signature (EOA
   *              first, then ERC-1271) and consumes the challenge atomically
   *              on success, so that it signs in exactly once
   */
  async verifyOneTimeChallengeEth(
    address: string,
    message: string,
    signature: string,
  ): Promise<ChallengeVerification> {
    const app = appOrigin();
    const problem = siweMessageProblem(message, {
      address,
      domain: app.host,
      origin: app.origin,
      chainId: ActiveChainConfig.id,
      now: new Date(),
    });
    if (problem) {
      return { ok: false, reason: problem };
    }
    if (!signature) {
      return { ok: false, reason: 'no signature' };
    }
    const cacheKey = this.getChallengeCacheKey(parseSiweMessage(message).nonce);
    // review 7, Y1: a state-store failure is a 503, never "unknown challenge"
    const challenge = await this.cacheService.getState<string>(cacheKey);
    if (!challenge || challenge !== message) {
      return { ok: false, reason: 'unknown, used or expired challenge' };
    }

    let transport: AuthSupportedWalletTransport = null;
    if (this.verifyChallengeSignatureEoa(address, challenge, signature)) {
      transport = AuthSupportedWalletTransport.INJECTED;
    } else if (
      await this.verifyChallengeSignatureErc1271(address, challenge, signature)
    ) {
      transport = AuthSupportedWalletTransport.CONTRACT;
    }
    if (!transport) {
      return { ok: false, reason: 'invalid signature' };
    }

    // Consume: read-and-delete is one atomic step, so of any number of
    // requests that verified the same signature exactly one gets the
    // challenge back and signs in. (A wrong signature does not consume it.)
    const consumed = await this.cacheService.takeCache<string>(cacheKey);
    return consumed === challenge
      ? { ok: true, transport }
      : { ok: false, reason: 'unknown, used or expired challenge' };
  }

  private async generateUsername(address: string): Promise<string> {
    const username = `user_${address.slice(2, 10).toLowerCase()}`;
    const isTaken = await this.accountRepository.findOne({
      attributes: ['id'],
      where: { username },
    });
    return isTaken ? `u_${crypto.randomBytes(6).toString('hex')}` : username;
  }

  private async createAccountAndWallet(
    accountSignInDto: AccountAuthBaseDto,
    verifiedTransport: AuthSupportedWalletTransport,
  ): Promise<Wallet> {
    const address = accountSignInDto.address.toLowerCase();
    const username = await this.generateUsername(address);
    try {
      return await this.sequelizeInstance.transaction(
        async (t: Transaction) => {
          const newAccount = await this.accountRepository.create(
            { username },
            { transaction: t },
          );
          return this.walletsRepository.create(
            {
              accountId: newAccount.id,
              transport:
                verifiedTransport === AuthSupportedWalletTransport.CONTRACT
                  ? verifiedTransport
                  : accountSignInDto.transport,
              provider: accountSignInDto.provider,
              chainFamily: AuthSupportedChainFamily.ETH,
              address,
              isMainWallet: true,
            },
            { transaction: t },
          );
        },
      );
    } catch (e) {
      // a concurrent sign-in of the same address may have created it first
      const wallet = await this.walletsRepository.findOne({
        where: { address },
      });
      if (wallet) {
        return wallet;
      }
      this.logger.error(`createAccountAndWallet: ${e.message}`);
      throw new HttpException(
        'handleSignInEth: unable to create account',
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }
  }

  /**
   * @async
   * @function handleSignInEth
   * @description handles sign-in by EVM wallets (EOA or ERC-1271 contract).
   *              The account and wallet are created on first sign-in.
   * @param {AccountAuthBaseDto} accountSignInDto sign in payload
   * @return {Promise<string>} jwt_string
   */
  async handleSignInEth(accountSignInDto: AccountAuthBaseDto): Promise<string> {
    const address = accountSignInDto.address.toLowerCase();

    const verification = await this.verifyOneTimeChallengeEth(
      address,
      accountSignInDto.message,
      accountSignInDto.signature,
    );
    if (verification.ok === false) {
      throw new HttpException(
        `handleSignInEth: ${verification.reason}`,
        HttpStatus.UNAUTHORIZED,
      );
    }
    const verifiedTransport = verification.transport;

    const wallet =
      (await this.walletsRepository.findOne({ where: { address } })) ||
      (await this.createAccountAndWallet(accountSignInDto, verifiedTransport));

    return this.getJwtTokenByAccountId(wallet.accountId, wallet.id);
  }

  /**
   * DANGER: This function is for internal use only, do not expose to the public
   * 危險: 請謹慎使用此function，不要對外公開
   * @param accountId
   * @param walletId wallet used to sign in, defaults to the first wallet
   * @returns
   */
  async getJwtTokenByAccountId(
    accountId: string,
    walletId?: string,
  ): Promise<string> {
    const account = await this.accountRepository.findOne({
      attributes: ['id', 'username', 'avatarUrl', 'block'],
      where: {
        id: accountId,
      },
      include: [
        {
          attributes: ['id', 'address', 'provider'],
          model: Wallet,
          as: 'wallets',
          required: false,
        },
      ],
    });

    if (!account) {
      throw new HttpException(
        `Account not found (or not bound)`,
        HttpStatus.BAD_REQUEST,
      );
    }

    this._checkAccountOrThrowException(account);
    const wallet = walletId
      ? account.wallets.find((w) => w.id === walletId)
      : account.wallets[0];
    if (!wallet) {
      throw new HttpException(`Wallet not found`, HttpStatus.BAD_REQUEST);
    }
    const payload = new LootexJwtPayload(
      account.id,
      account.username,
      account.avatarUrl,
      wallet.id,
    );

    return this.jwtService.signAsync(payload.toObject(), {
      secret: this.configurationService.get('JWT_SECRET'),
      algorithm: this.configurationService.get('JWT_ALGORITHM'),
      expiresIn: this.configurationService.get('JWT_EXPIRES_IN'),
    });
  }

  private _checkAccountOrThrowException(account: Account) {
    if (account.block === BlockStatus.BLOCKED) {
      throw new HttpException('Account FORBIDDEN', HttpStatus.FORBIDDEN);
    }
  }
}
