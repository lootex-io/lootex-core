import { TraitsQuery } from './../asset/asset.dto';
import { Category } from '@/api/v3/order/order.interface';
import {
  ArrayMaxSize,
  IsArray,
  IsInt,
  IsString,
  IsOptional,
  Matches,
  MaxLength,
} from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';

import { ChainId } from '@/common/utils/types';
import { IsTraitsQueryList, parseJsonQuery } from '@/common/validators/query-shapes';
import { QueryPrice } from '@/common/validators/price-field';
import { BooleanField } from '@/common/validators/safe-transforms';
import {
  QUERY_TEXT_MAX,
  QueryAddress,
  QueryChainId,
  QueryLimit,
  QueryPage,
  QueryText,
  QueryTextList,
} from '@/common/validators/query-fields';

export class keywordsBaseQueryDTO {
  @ApiProperty()
  @IsOptional()
  // `keywords=a,b` or `keywords=a&keywords=b`; T1: at most 10, no NUL
  @QueryTextList({ maxItems: 10, commaSeparated: true })
  keywords: string[];

  // V3 (review 5): the decimal of every request price (common/validators/price-field.ts)
  @ApiProperty({ required: false, example: '0.5' })
  @QueryPrice()
  readonly priceMin?: string;

  @ApiProperty({ required: false, example: '2.25' })
  @QueryPrice()
  readonly priceMax?: string;

  @ApiProperty({ required: false })
  @IsOptional()
  @QueryText(20)
  readonly priceSymbol?: string;

  @ApiProperty({ required: false })
  @IsOptional()
  @QueryText(20)
  readonly platformType?: string;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(10)
  @IsString({ each: true })
  @MaxLength(20, { each: true })
  readonly orderStatus?: Category[];

  @Transform(parseJsonQuery)
  @IsOptional()
  @IsTraitsQueryList()
  traits: TraitsQuery[];

  @ApiProperty({ required: false })
  @IsOptional()
  @QueryText(100)
  readonly username?: string;

  @ApiProperty({ required: false })
  @IsOptional()
  @QueryText(100)
  readonly excludeUsername?: string;

  @ApiProperty()
  @IsOptional()
  @QueryAddress()
  readonly walletAddress: string;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100) // R16
  @IsString({ each: true })
  @MaxLength(QUERY_TEXT_MAX, { each: true })
  @Matches(/^[^\u0000]*$/, { each: true })
  readonly collectionSlugs?: string[];

  @ApiProperty({ required: false, default: 20 })
  @QueryLimit()
  limit: number;

  @ApiProperty({ default: 1 })
  @QueryPage()
  page: number;

  @ApiProperty()
  @QueryChainId()
  chainId: ChainId;

  @ApiProperty({
    name: '排序参数',
    description:
      '默認 正序，"-" 倒序。多個排序字段以英文符號","分隔開。 目前createAt可以不用添加，默認是排序最後添加-createdAt， 如sortBy=-likeCount等價於sortBy=-likeCount,-createdAt',
    examples: [
      'sortBy=bestListPrice',
      'sortBy=bestOfferPrice',
      'sortBy=-likeCount',
      'sortBy=-likeCount,-createdAt',
    ],
    required: false,
  })
  @IsOptional()
  @QueryTextList({ maxItems: 10, max: 50, commaSeparated: true })
  sortBy: [string];

  @ApiProperty()
  @BooleanField() // U20: true / false / 1 / 0, else a 400
  isVerified: boolean;
}

export class collectionQueryDTO extends keywordsBaseQueryDTO {
  @ApiProperty()
  @IsOptional()
  @QueryText(20)
  // alldays, 30days, 7days, today
  tradingDays: string;

  @ApiProperty()
  @BooleanField()
  isSimple: boolean;
}

export class keywordsAssetsQueryDTO extends keywordsBaseQueryDTO {
  @ApiProperty()
  @QueryChainId({ optional: false })
  chainId: ChainId;

  @ApiProperty()
  @BooleanField()
  isCount: boolean;
}
