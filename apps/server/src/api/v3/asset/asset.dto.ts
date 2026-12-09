import {
  IsEthereumAddress,
  IsInt,
  IsString,
  IsNumberString,
  IsOptional,
  IsNotEmpty,
} from 'class-validator';
import { Transform } from 'class-transformer';
import { ChainId } from '@/common/utils/types';
import { ApiProperty } from '@nestjs/swagger';
import { queryLimit } from '@/common/utils/utils.pure';
import { IsTraitsQueryList, parseJsonQuery } from '@/common/validators/query-shapes';
import { BooleanField } from '@/common/validators/safe-transforms';
import {
  QueryAddress,
  QueryChainId,
  QueryLimit,
  QueryPage,
  QueryText,
  QueryUintString,
  QueryUuid,
} from '@/common/validators/query-fields';

export class TraitsQuery {
  @IsString()
  traitType: string;

  @IsString()
  value: string;
}
export class AssetListQueryDTO {
  @ApiProperty()
  @IsOptional()
  @QueryAddress()
  ownerAddress: string;

  @ApiProperty({ default: 1 })
  @QueryChainId({ optional: false })
  chainId: ChainId;

  @ApiProperty({ required: false })
  @IsOptional()
  @QueryText()
  collectionSlug?: string;

  @ApiProperty({ required: false, default: 20 })
  @QueryLimit()
  limit: number;

  @ApiProperty({ default: 1 })
  @QueryPage()
  page: number;

  @Transform(parseJsonQuery)
  @IsOptional()
  @IsTraitsQueryList()
  traits: TraitsQuery[];
}

export class AssetParamsDTO {
  @ApiProperty()
  @QueryUuid()
  id: string;

  @ApiProperty({ default: 50 })
  @Transform(({ value: limit }) => {
    return parseInt(limit, 10);
  })
  @Transform(queryLimit)
  @IsOptional()
  @IsInt()
  limit: number;

  @ApiProperty({ default: 1 })
  @IsOptional()
  @QueryPage()
  page: number;
}

export class AssetChainFamilyParamsDTO {
  @ApiProperty()
  @QueryText(50)
  chainShortName: string;

  @ApiProperty()
  @QueryAddress()
  contractAddress: string;

  @ApiProperty()
  @QueryUintString()
  tokenId: string;
}

export class SyncAssetsByContractParamsDTO {
  @ApiProperty()
  @QueryText(50)
  chainShortName: string;

  @ApiProperty()
  @QueryAddress()
  contractAddress: string;
}

export class GetAssetsByUsernameParamsDTO {
  @ApiProperty()
  @QueryText(100)
  username: string;
}

export class GetAssetsByUsernameQueryDTO {
  @ApiProperty()
  @QueryChainId()
  chainId: ChainId;

  @ApiProperty({ required: false, default: 20 })
  @QueryLimit()
  limit: number;

  @ApiProperty({ default: 1 })
  @QueryPage()
  page: number;
}

export class AssetUserHoldingQueryDTO {
  @ApiProperty()
  @QueryAddress()
  contractAddress: string;

  @ApiProperty()
  @QueryUintString()
  tokenId: string;

  @ApiProperty()
  @IsOptional()
  @QueryAddress()
  ownerAddress: string;

  @ApiProperty()
  @QueryText(100)
  @IsOptional()
  username: string;

  @ApiProperty()
  @QueryChainId({ optional: false })
  chainId: string;
}

export class AssetCountDTO {
  @ApiProperty()
  @QueryText(100)
  username: string;
}

export class FeatchAssetsDTO {
  @ApiProperty()
  @IsString()
  username: string;
}

export class SyncCollectionDTO {
  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  chainId: string;

  @ApiProperty()
  @QueryAddress()
  @IsNotEmpty()
  contractAddress: string;

  @ApiProperty({
    default: false,
    description:
      '默认false. \nforce == true，表示不管原本有沒有 metadata 都強迫刷新\n' +
      '\n' +
      'force == false，表示只刷新沒有 metadata or metadata 為空的 asset',
    required: false,
  })
  @BooleanField({ default: false }) // U20: true / false / 1 / 0, else a 400
  force = false;

  @ApiProperty({
    description: '刷新asset的个数, 不传代表全部',
    required: false,
  })
  @IsInt()
  // digits only (Number() of an object threw: U12)
  @Transform(({ value }) =>
    typeof value === 'string' && /^[0-9]{1,9}$/.test(value) ? Number(value) : value,
  )
  @IsOptional()
  assetNum;

  @ApiProperty({
    default: false,
    description: '默认false, 是否取消',
    required: false,
  })
  @BooleanField({ default: false })
  cancel = false;
}
