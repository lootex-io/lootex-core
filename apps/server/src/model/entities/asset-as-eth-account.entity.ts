import {
  DataType,
  Table,
  Column,
  Model,
  AllowNull,
  Default,
  PrimaryKey,
  IsUUID,
  BeforeSave,
  BeforeUpdate,
  HasOne,
} from 'sequelize-typescript';
import { ADDRESS_ATTRIBUTES, addressHooks } from './canonical-address';

import { Asset } from './asset.entity';
import { Wallet } from './wallet.entity';

@Table({
  tableName: 'asset_as_eth_account',
  timestamps: true,
  createdAt: 'createdAt',
  updatedAt: 'updatedAt',
  hooks: addressHooks(ADDRESS_ATTRIBUTES.AssetAsEthAccount),
})
export class AssetAsEthAccount extends Model {
  // ownerAddress is made canonical by addressHooks (canonical-address.ts)
  // when it is written (review 5: one place, only for written attributes)
  @BeforeSave
  static setDefaultTimeWhenSave(instance: AssetAsEthAccount) {
    const now = new Date().toISOString();
    instance.updatedAt = now;
  }

  @BeforeUpdate
  static setDefaultTimeWhenUpdate(instance: AssetAsEthAccount) {
    const now = new Date().toISOString();
    instance.updatedAt = now;
  }

  @IsUUID('all')
  @Default(DataType.UUIDV4)
  @PrimaryKey
  @Column({
    field: 'id',
    type: DataType.UUIDV4,
  })
  id: string;

  @IsUUID('all')
  @Column({
    field: 'asset_id',
    type: DataType.UUIDV4,
  })
  assetId: string;

  @IsUUID('all')
  @Column({
    field: 'contract_id',
    type: DataType.UUIDV4,
  })
  contractId: string;

  @AllowNull(true)
  @Default('0')
  @Column({
    field: 'quantity',
    type: DataType.STRING,
  })
  quantity: string;

  @AllowNull(true)
  @Default(null)
  @Column({
    field: 'owner_address',
    type: DataType.STRING,
  })
  ownerAddress: string;

  @AllowNull(true)
  @Default(null)
  @Column({
    field: 'created_at',
    type: DataType.TIME(),
  })
  createdAt: string;

  @AllowNull(true)
  @Default(null)
  @Column({
    field: 'updated_at',
    type: DataType.TIME(),
  })
  updatedAt: string;

  @AllowNull(true)
  @Default(null)
  @Column({
    field: 'deleted_at',
    type: DataType.TIME(),
  })
  deletedAt: string;

  @HasOne(() => Asset, { foreignKey: 'id', sourceKey: 'assetId', as: 'Asset' })
  Asset: Asset;

  @HasOne(() => Wallet, {
    foreignKey: 'address',
    sourceKey: 'ownerAddress',
    as: 'Wallet',
  })
  Wallet: Wallet;
}
