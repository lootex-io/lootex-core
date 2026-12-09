import {
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
} from '@nestjs/common';
import {
  Account,
  Asset,
  AssetAsEthAccount,
  Contract,
  Wallet,
} from '@/model/entities';
import {
  AccountAttributes,
  AccountMinAttributes,
  GetAccountQuery,
  GetAccountsQuery,
  GetAccountsResponse,
} from '@/api/v3/account/account.interface';
import { literal, Op, Sequelize, WhereOptions } from 'sequelize';
import { uintOfTextSql } from '@/core/dao/castable';

/** X8 (review 6): the stored quantity text as a number, NULL when it is not a uint */
const QUANTITY_UINT_SQL = uintOfTextSql('"AssetAsEthAccount"."quantity"');
import { InjectModel } from '@nestjs/sequelize';
import { BlockStatus } from '@/model/entities/constant-model';
import { ProviderTokens } from '@/model/providers';
import {} from './account.dto';
import { QUEUE_ENV, QUEUE_STATUS } from '@/common/utils';

import { SimpleException } from '@/common/utils/simple.util';

export interface ReturnAccount extends Account {}

/**
 * The lookup an account query names: a non-empty username and / or a wallet
 * address (lower-cased), nothing else; null when it names neither (U12).
 */
export const accountLookupKey = (query: GetAccountQuery | undefined): GetAccountQuery | null => {
  const key: GetAccountQuery = {};
  if (typeof query?.username === 'string' && query.username !== '') {
    key.username = query.username;
  }
  if (typeof query?.walletAddress === 'string' && query.walletAddress !== '') {
    key.walletAddress = query.walletAddress.toLowerCase();
  }
  return key.username === undefined && key.walletAddress === undefined ? null : key;
};

@Injectable()
export class AccountService {
  protected readonly logger = new Logger(AccountService.name);

  constructor(
    @InjectModel(Asset)
    private readonly assetRepository: typeof Asset,

    @InjectModel(AssetAsEthAccount)
    private readonly assetAsEthAccountRepository: typeof AssetAsEthAccount,

    @InjectModel(Account)
    private readonly accountRepository: typeof Account,

    @InjectModel(Wallet)
    private readonly walletRepository: typeof Wallet,

    @Inject(ProviderTokens.Sequelize)
    private readonly sequelizeInstance: Sequelize,
  ) {}

  async getOwners(options: GetAccountsQuery): Promise<GetAccountsResponse> {
    // review 3: without the three parameters this answered undefined, which
    // the controller destructured into a 500
    if (!(options.chainId && options.contractAddress && options.tokenId)) {
      throw new HttpException(
        'chainId, contractAddress and tokenId are required',
        HttpStatus.BAD_REQUEST,
      );
    }
    {
      try {
        const asset = await this.assetRepository.findOne({
          attributes: ['id'],
          where: {
            tokenId: options.tokenId,
            chainId: options.chainId,
          },
          include: [
            {
              attributes: ['id'],
              model: Contract,
              where: {
                address: options.contractAddress.toLowerCase(),
              },
            },
          ],
        });

        // an unknown asset has no owners (was: asset.id of null, a 500)
        if (!asset) {
          return { accounts: [], count: 0 };
        }

        const { rows, count } =
          await this.assetAsEthAccountRepository.findAndCountAll({
            attributes: ['ownerAddress', 'quantity', 'updatedAt'],
            where: {
              assetId: asset.id,
              quantity: {
                [Op.ne]: '0',
              },
            },
            include: [
              {
                attributes: ['id'],
                model: Wallet,
                required: false,
                include: [
                  {
                    attributes: ['id', 'username', 'avatarUrl'],
                    model: Account,
                  },
                ],
              },
            ],
            limit: options.limit,
            offset: (options.page - 1) * options.limit,
            order: [[literal(QUANTITY_UINT_SQL), 'DESC NULLS LAST']], // quantity is a string; a non-uint sorts last (X8)
          });

        const accounts = rows.map((owner) => {
          return {
            id: owner.Wallet?.Account.id,
            username: owner.Wallet?.Account.username,
            avatarUrl: owner.Wallet?.Account.avatarUrl,
            address: owner.ownerAddress,
            quantity: owner.quantity,
            updatedAt: owner.updatedAt,
          };
        });
        return { accounts, count };
      } catch (err) {
        return Promise.reject(err);
      }
    }
  }

  async getProfile(username) {
    try {
      const account = await this.getAccountByUsername(username);
      if (!account) {
        throw new HttpException('account not found', HttpStatus.BAD_REQUEST);
      }
      if (account.block === BlockStatus.BLOCKED) {
        throw new HttpException('Account FORBIDDEN', HttpStatus.FORBIDDEN);
      }
      return account;
    } catch (err) {
      // a 4xx we raised keeps its message; anything else is a
      // generic 500 from the exception filter (never err.message)
      throw err;
    }
  }

  async getAccountByUsername(username: string): Promise<ReturnAccount> {
    try {
      const account = await this.accountRepository.findOne({
        attributes: AccountAttributes,
        where: {
          username,
          deletedAt: null,
        },
        include: [
          {
            model: Wallet,
            required: true,
            where: {
              status: 'ACTIVE',
            },
            attributes: ['address', 'isMainWallet', 'chainFamily', 'provider'],
          },
        ],
      });

      // an unknown username is "not found" for the caller (was: toJSON of
      // null, a 500)
      if (!account) {
        return null;
      }
      const returnAccount = account.toJSON() as ReturnAccount;

      return returnAccount;
    } catch (err) {
      return Promise.reject(err);
    }
  }

  async getUserInfo(query: GetAccountQuery) {
    try {
      // U12: a username or a wallet address, or nothing is looked up (was
      // `_.isEmpty(query)`: `?foo=1` passed it and answered the first account)
      const key = accountLookupKey(query);
      if (!key) {
        throw new HttpException('username or walletAddress is required', HttpStatus.BAD_REQUEST);
      }
      const account = await this.getAccountByQuery(key);
      if (!account) {
        throw new HttpException('Account NOT FOUND', HttpStatus.NOT_FOUND);
      }
      if (account.block === BlockStatus.BLOCKED) {
        throw new HttpException('Account FORBIDDEN', HttpStatus.FORBIDDEN);
      }

      return account;
    } catch (err) {
      // a 4xx we raised keeps its message; anything else is a
      // generic 500 from the exception filter (never err.message)
      throw err;
    }
  }

  async getSimpleAccountByQuery(lookup: GetAccountQuery) {
    // U12: without a username / wallet the where clauses were empty and the
    // first account in the table was answered
    const query = accountLookupKey(lookup);
    if (!query) return null;
    try {
      return await this.accountRepository.findOne({
        subQuery: false,
        attributes: AccountMinAttributes,
        include: [
          {
            model: Wallet,
            required: true,
            where: query.walletAddress
              ? {
                  address: query.walletAddress.toLowerCase(),
                }
              : {},
            attributes: ['address', 'isMainWallet', 'chainFamily', 'provider'],
          },
        ],
        where: query.username
          ? {
              username: query.username,
            }
          : {},
      });
    } catch (err) {
      // a 4xx we raised keeps its message; anything else is a
      // generic 500 from the exception filter (never err.message)
      throw err;
    }
  }

  async getAccountByQuery(lookup: GetAccountQuery): Promise<ReturnAccount> {
    const query = accountLookupKey(lookup);
    if (!query) return;
    const where: WhereOptions = {};

    if (query.username) {
      where.username = query.username;
    }
    if (query.walletAddress) {
      const wallet = await Wallet.findOne({
        where: {
          address: query.walletAddress,
        },
      });
      if (!wallet) {
        return;
      }
      where.id = wallet.accountId;
    }

    try {
      const account = await this.accountRepository.findOne({
        attributes: AccountAttributes,
        where,
        include: [
          {
            model: Wallet,
            required: true,
            where: {
              status: 'ACTIVE',
            },
            attributes: ['address', 'isMainWallet', 'chainFamily', 'provider'],
          },
        ],
      });

      if (!account) {
        return;
      }

      return account.toJSON() as ReturnAccount;
    } catch (err) {
      return Promise.reject(err);
    }
  }
}
