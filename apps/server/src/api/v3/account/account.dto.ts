import {
  IsOptional,
  IsString,
  IsEthereumAddress,
  IsNumberString,
  IsInt,
  IsNumber,
} from 'class-validator';
import { BooleanField } from '@/common/validators/safe-transforms';
import { Transform } from 'class-transformer';
import { StoredUrlField } from '@/common/validators/stored-url';
import { ChainId } from '@/common/utils/types';
import { ApiProperty } from '@nestjs/swagger';
import {
  QueryAddress,
  QueryChainId,
  QueryLimit,
  QueryPage,
  QueryText,
  QueryUintString,
} from '@/common/validators/query-fields';
export class UpdateAccountDTO {
  @ApiProperty()
  @StoredUrlField('media') // S14
  avatarUrl?: string;

  @ApiProperty({ required: false })
  @IsOptional()
  @QueryText(1000)
  introduction?: string;
}

export class GetAccountAssetsDTO {
  @ApiProperty()
  @IsString()
  username: string;

  @ApiProperty()
  @IsOptional()
  @IsNumberString()
  chainId: ChainId;

  @ApiProperty()
  @QueryPage()
  page: number;

  @ApiProperty({ required: false, default: 20 })
  @QueryLimit()
  limit: number;
}

export class GetAccountCollectionsDTO {
  @ApiProperty()
  @IsString()
  username: string;

  @ApiProperty()
  @IsOptional()
  @IsString()
  chainShortName: string;

  @ApiProperty()
  @QueryPage()
  page: number;

  @ApiProperty({ required: false, default: 20 })
  @QueryLimit()
  limit: number;
}
export class GetAccountsQueryDTO {
  @ApiProperty()
  @QueryPage()
  page: number;

  @ApiProperty({ required: false, default: 20 })
  @QueryLimit()
  limit: number;

  @ApiProperty()
  @QueryChainId()
  chainId: ChainId;

  @ApiProperty()
  @IsOptional()
  @QueryAddress()
  contractAddress: string;

  @ApiProperty()
  @IsOptional()
  @QueryUintString()
  tokenId: string;
}

export class GetAccountQueryDTO {
  @ApiProperty()
  @IsOptional()
  @QueryAddress()
  walletAddress: string;

  @ApiProperty()
  @IsOptional()
  @QueryText(100)
  username: string;
}

export class UserAccountDTO {
  @ApiProperty()
  @QueryText(100)
  username: string;
}

// [
// 	{
// 		"name": "video1",
// 		"description": "blablabla",
// 		"cover": "https://lootex-dev-cdn.imgix.net/hash0.png", // only support jpg/png
// 		"url": "https://lootex-dev-cdn.imgix.net/hash1.mp4",
// 		"contentType": "video/mp4"
// 	},
// 	{
// 		"name": "img1",
// 		"description": "blablablabla",
// 		"url": "https://lootex-dev-cdn.imgix.net/hash3.png",
// 		"contentType": "image/png"
// 	},
// ]

export class ChangeChainStatsVisibilityDto {
  @ApiProperty({ title: 'visibility' })
  @IsString()
  visibility: string;
}

export class SyncChainStatsTaskDto {
  @ApiProperty({ title: 'username' })
  @IsOptional()
  @IsString()
  username?: string;

  @ApiProperty({ title: 'day scope' })
  @IsNumber()
  // digits only (Number() of an object threw: U12)
  @Transform(({ value }) =>
    typeof value === 'string' && /^[0-9]{1,5}$/.test(value) ? Number(value) : value,
  )
  @IsOptional()
  days?: number;

  @ApiProperty({
    default: false,
    description: '默认false, 是否取消',
    required: false,
  })
  @BooleanField({ default: false }) // U20
  cancel = false;
}
