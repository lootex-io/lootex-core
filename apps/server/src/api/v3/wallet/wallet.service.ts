import { HttpException, HttpStatus, Injectable, Logger } from '@nestjs/common';
import { Account, Wallet } from '@/model/entities';
import { InjectModel } from '@nestjs/sequelize';
import { AuthSupportedWalletProviderEnum } from '../auth/auth.interface';

@Injectable()
export class WalletService {
  protected readonly logger = new Logger(WalletService.name);

  constructor(
    @InjectModel(Wallet)
    private walletRepository: typeof Wallet,

    @InjectModel(Account)
    private accountRepository: typeof Account,
  ) {}

  async getWalletsByUsername(username: string): Promise<Wallet[]> {
    try {
      const account = await this.accountRepository.findOne({
        where: {
          username,
        },
      });

      if (!account) {
        throw new HttpException('account not found', HttpStatus.BAD_REQUEST);
      }

      const wallets = await this.walletRepository.findAll({
        where: {
          accountId: account.id,
        },
      });

      return wallets;
    } catch (err) {
      this.logger.error(err);
      return Promise.reject(err);
    }
  }

  /**
   * 如果是 Privy 的 embed wallet, 要去拿 SA 的地址
   * 如果是其他的則回傳原本的地址
   * @param address
   */
  async getUserSaWalletAddressByAddress(
    walletAddress: string,
  ): Promise<string> {
    try {
      let address = walletAddress?.toLowerCase();

      // 如果是 SA，要去拿 SA address
      const userAddress = await this.walletRepository.findOne({
        attributes: ['accountId', 'address', 'provider'],
        where: {
          address,
        },
      });

      if (
        userAddress.provider == AuthSupportedWalletProviderEnum.PRIVY_LIBRARY
      ) {
        const saWallet = await this.walletRepository.findOne({
          attributes: ['address'],
          where: {
            accountId: userAddress.accountId,
            provider: AuthSupportedWalletProviderEnum.PRIVY_LIBRARY_SA,
          },
        });
        address = saWallet.address;
      }

      return address;
    } catch (err) {
      this.logger.log(
        `[getUserSaWalletAddressByAddress]: ${walletAddress} ${err}`,
      );
      return walletAddress?.toLowerCase();
    }
  }

  async getUserSaWalletAddressByWallet(wallet: Wallet): Promise<string> {
    try {
      let address = wallet.address?.toLowerCase();
      if (wallet.provider == AuthSupportedWalletProviderEnum.PRIVY_LIBRARY) {
        const saWallet = await this.walletRepository.findOne({
          attributes: ['address'],
          where: {
            accountId: wallet.accountId,
            provider: AuthSupportedWalletProviderEnum.PRIVY_LIBRARY_SA,
          },
        });
        address = saWallet.address;
      }

      return address;
    } catch (err) {
      this.logger.log(
        `[getUserSaWalletAddressByAddress]: ${wallet.address} ${err}`,
      );
      return wallet.address?.toLowerCase();
    }
  }
}
