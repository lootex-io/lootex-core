import {
  AuthEntityStatus,
  AuthSupportedChainFamily,
  AuthSupportedWalletProviderEnum,
  AuthSupportedWalletTransport,
} from '@/api/v3/auth/auth.interface';
import {
  DataType,
  Table,
  Column,
  Model,
  AllowNull,
  Default,
  PrimaryKey,
  IsUUID,
  CreatedAt,
  UpdatedAt,
  DeletedAt,
  ForeignKey,
  HasOne,
  DefaultScope,
} from 'sequelize-typescript';
import { ADDRESS_ATTRIBUTES, addressHooks } from './canonical-address';
import { Account } from './account.entity';

/**
 * Review 9, S2: the ONE accessor of `user_wallets`. A row a migration flagged
 * `legacy_quarantined` (202612080043: a later duplicate of the address of
 * another account's wallet, or not an address at all) is, as an address,
 * another account's: it confers no rights and no identity (no sign-in, no
 * session, no order or collection rights, not shown). Readers get only the
 * other rows:
 *   - the default scope below: every finder, count, update and destroy of
 *     Wallet, and every `include` of Wallet (Sequelize 6 injects the included
 *     model's default scope; give each include an explicit `required:`, the
 *     scope's `where` otherwise makes it an inner join);
 *   - ACTIVE_USER_WALLETS_SQL for raw SQL (`JOIN ${ACTIVE_USER_WALLETS_SQL} uw`).
 * Nothing else calls `.unscoped()` / `.scope()` on Wallet, filters on the flag
 * or names the table (guard: common/guards/wallet-quarantine.review9.spec.ts).
 * An operator resolves a quarantined row in SQL (README, "Wallet quarantine").
 */
export const ACTIVE_USER_WALLETS_SQL =
  '(SELECT * FROM user_wallets WHERE NOT legacy_quarantined)';

@DefaultScope(() => ({ where: { legacyQuarantined: false } }))
@Table({
  tableName: 'user_wallets',
  timestamps: true,
  createdAt: 'createdAt',
  updatedAt: 'updatedAt',
  // only an EVM address matches the pattern; SOL / FLOW / APTOS keep their case
  hooks: addressHooks(ADDRESS_ATTRIBUTES.Wallet),
})
export class Wallet extends Model {
  @IsUUID('all')
  @Default(DataType.UUIDV4)
  @PrimaryKey
  @Column({
    field: 'id',
    type: DataType.UUID,
  })
  id: string;

  @ForeignKey(() => Account)
  @AllowNull(false)
  @IsUUID('all')
  @Column({
    field: 'account_id',
    type: DataType.UUID,
  })
  accountId: string;

  // @dev transport: Wallet transport type
  //                 Difference in validation method require such identifier,
  //                 and this cannot be asserted solely by wallet product name
  //      'Injected': means it's from browser extension or wallet browser
  //                  e.g. MetaMask extension, MetaMask Mobile browser, Phantom extension, Petra extension
  //      'Contract': means it's from a ERC-1271 compatible wallet (usually Multisig)
  //                  e.g. Blocto Wallet Mobile, Argent Wallet (upcoming Gnosis)
  //      'Library': means it's connected with a library as provider
  //                  e.g. WalletConnect, Flow/Blocto wallet in browser (FLOW), Torus Social Wallet
  @AllowNull(false)
  @Column({
    field: 'transport',
    type: DataType.ENUM('Injected', 'Contract', 'Library'),
  })
  transport: AuthSupportedWalletTransport;

  // @dev should be sync'ed with interface
  @AllowNull(false)
  @Default('OTHERS')
  @Column({
    field: 'provider',
    type: DataType.ENUM(
      'METAMASK_INJECTED',
      'PHANTOM_INJECTED',
      'COINBASE_INJECTED',
      'QUBIC_INJECTED',
      'PETRA_INJECTED',
      'COMPATIBLE_INJECTED',
      'QUBIC_LIBRARY',
      'WALLET_CONNECT_1_LIBRARY',
      'TORUS_LIBRARY',
      'PRIVY_LIBRARY',
      'PRIVY_LIBRARY_SA',
      'FLOW_LIBRARY',
      'BLOCTO_WALLET_MOBILE',
      'TRUST_WALLET_MOBILE',
    ),
  })
  provider: AuthSupportedWalletProviderEnum;

  @AllowNull(false)
  @Default('EVM')
  @Column({
    field: 'chain_family',
    type: DataType.ENUM('ETH', 'SOL', 'FLOW', 'APTOS'),
  })
  chainFamily: AuthSupportedChainFamily;

  @AllowNull(true)
  @Default(false)
  @Column({
    field: 'is_main_wallet',
    type: DataType.BOOLEAN,
  })
  isMainWallet: boolean;

  @AllowNull(false)
  @Column({
    field: 'address',
    type: DataType.STRING,
  })
  address: string;

  @AllowNull(false)
  @Default('ACTIVE')
  @Column({
    field: 'status',
    type: DataType.ENUM('ACTIVE', 'SUSPEND'),
  })
  status: AuthEntityStatus;

  @AllowNull(true)
  @Default(null)
  @Column({
    field: 'raw_data',
    type: DataType.TEXT,
  })
  rawData: string;

  @CreatedAt
  @Column({
    field: 'created_at',
    type: DataType.TIME(),
  })
  createdAt: Date;

  @UpdatedAt
  @Column({
    field: 'updated_at',
    type: DataType.TIME(),
  })
  updatedAt: Date;

  @DeletedAt
  @Column({
    field: 'deleted_at',
    type: DataType.TIME(),
  })
  deletedAt: Date;

  @HasOne(() => Account, {
    foreignKey: 'id',
    sourceKey: 'accountId',
  })
  Account: Account;

  // review 5, V10: a row a migration kept as it was (202612080042 /
  // 202612080043); set by migrations only, never written by the application
  // (canonical-address.ts QUARANTINE_ATTRIBUTE; no default, so an INSERT
  // leaves it to the database)
  @Column({
    field: 'legacy_quarantined',
    type: DataType.BOOLEAN,
  })
  legacyQuarantined: boolean;
}
