import {
  IsString,
  IsBoolean,
  IsInt,
  IsArray,
  IsOptional,
  ValidateNested,
  IsEthereumAddress,
  isEthereumAddress,
  IsIn,
  ArrayMaxSize,
  MaxLength,
  ValidateBy,
  ValidateIf,
} from 'class-validator';
import { StoredUrlField } from '@/common/validators/stored-url';
import { BooleanField } from '@/common/validators/safe-transforms';
import {
  FEE_PERCENT_DECIMALS,
  parseFeePercent,
} from '@/core/order-shape/fee-percent';
import { Transform, Type } from 'class-transformer';
import { ChainId, ExternalLink } from '@/common/utils/types';
import { ApiProperty } from '@nestjs/swagger';
import { ChainShortNameEnum } from '@/model/entities';
import { TimeRange } from './collection.interface';
import {
  QueryAddress,
  QueryChainId,
  QueryLimit,
  QueryPage,
  QueryText,
  QueryTextList,
} from '@/common/validators/query-fields';

// What an edit form sends back is what `GET collections/:slug` returned, with
// some fields changed: null for unset texts, numbers as numeric strings. All of
// that is accepted here.
// T10: an omitted field (undefined) stays omitted, so the update keeps the
// stored value; null / '' clear the address. Review 6, X23: any other
// non-string (a number, an object, true) is kept as it came, so that
// @IsEthereumAddress answers 400; it used to become null and clear the
// stored recipient.
const toLowerAddress = ({ value }) =>
  value === undefined
    ? undefined
    : value === null || value === ''
      ? null
      : typeof value === 'string'
        ? value.toLowerCase()
        : value;
// null (what GET answers for an unset fee) means "not supplied"
const nullToUndefined = ({ value }) => (value === null ? undefined : value);

/**
 * A fee percentage with at most FEE_PERCENT_DECIMALS decimals, 0-100, as a
 * canonical decimal string or a JS number whose String() is one (T10:
 * `0.0000001` was stored as "1e-7" and then blocked every order).
 */
const IsFeePercent = (): PropertyDecorator =>
  ValidateBy({
    name: 'isFeePercent',
    validator: {
      validate: (value: unknown) => {
        try {
          parseFeePercent(value);
          return true;
        } catch {
          return false;
        }
      },
      defaultMessage: () =>
        `$property must be a percentage from 0 to 100 with at most ${FEE_PERCENT_DECIMALS} decimals`,
    },
  });

/** at most this many external links on a collection */
const EXTERNAL_LINKS_MAX = 20;
/** at most this many characters in a link's name / placeholder / icon name */
const EXTERNAL_LINK_TEXT_MAX = 100;

/** One external link of a collection (S14: its url is https or empty). */
export class ExternalLinkDTO implements ExternalLink {
  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  @MaxLength(EXTERNAL_LINK_TEXT_MAX)
  name?: string;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  @MaxLength(EXTERNAL_LINK_TEXT_MAX)
  placeholder?: string;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  @MaxLength(EXTERNAL_LINK_TEXT_MAX)
  iconName?: string;

  @ApiProperty({ required: false })
  @StoredUrlField('link')
  url?: string;
}

// R10: the fields the owner may edit. chainId, chainShortName,
// contractAddress, slug, serviceFee and officialAddress are not part of it
// (the controller never reads them; an edit form may still send them).
export class CollectionUpdateDTO {
  @ApiProperty()
  @StoredUrlField('media') // S14
  bannerImageUrl: string;

  @ApiProperty()
  @StoredUrlField('media') // S14
  logoImageUrl: string;

  @ApiProperty()
  @StoredUrlField('media') // S14
  featuredImageUrl: string;

  @ApiProperty()
  @StoredUrlField('media') // S14
  featuredVideoUrl: string;

  @ApiProperty()
  @IsOptional()
  @IsString()
  @MaxLength(255)
  name: string;

  @ApiProperty()
  @IsOptional()
  @IsString()
  description: string;

  @ApiProperty({ required: false, type: [ExternalLinkDTO] })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(EXTERNAL_LINKS_MAX)
  @ValidateNested({ each: true })
  @Type(() => ExternalLinkDTO)
  externalLinks?: ExternalLinkDTO[];

  @ApiProperty()
  @IsOptional()
  @IsBoolean()
  isSensitive: boolean;

  // a canonical decimal string; a JS number whose String() is one is
  // accepted too (the edit form sends a number)
  @ApiProperty({ required: false, type: String })
  @Transform(nullToUndefined)
  @IsOptional()
  @IsFeePercent()
  creatorFee?: string;

  @ApiProperty()
  @Transform(nullToUndefined)
  @IsBoolean()
  @IsOptional()
  isCreatorFee?: boolean;

  @ApiProperty()
  @Transform(toLowerAddress)
  @IsOptional()
  @IsEthereumAddress()
  creatorFeeAddress: string;
}

export class CollectionParamsDTO {
  @ApiProperty()
  @QueryText()
  slug: string;
}

export class CollectionsParamsDTO {
  @ApiProperty()
  @QueryTextList({ maxItems: 100 }) // R16
  slugs: string[];
}

export class CollectionAssetsDTO {
  @ApiProperty()
  @QueryChainId({ optional: false })
  chainId: ChainId;

  @ApiProperty({ required: false, default: 20 })
  @QueryLimit()
  limit: number;

  @ApiProperty({ default: 1 })
  @QueryPage()
  page: number;
}

export class CollectionListSortQuery {
  //
}
export class CollectionListQueryDTO {
  @ApiProperty()
  @QueryText(100)
  @IsOptional()
  username: string;

  @ApiProperty()
  @IsOptional()
  @QueryAddress()
  contractAddress: string;

  @IsOptional()
  @QueryText()
  name: string;

  @IsOptional()
  @QueryText()
  slug: string;

  @IsOptional()
  @QueryText(100)
  holderUsername: string;

  @IsOptional()
  @QueryText(50)
  chainShortName: ChainShortNameEnum;

  @BooleanField() // U20: true / false / 1 / 0, else a 400
  force: boolean;

  @ApiProperty({ required: false, default: 20 })
  @QueryLimit()
  limit: number;

  @ApiProperty({ default: 1 })
  @QueryPage()
  page: number;
}

export class GetTradingBoardDTO {
  // required with isAllCollection (its query is per chain: without one it was
  // a 500, "Named replacement :chainId has no entry", found by e2e 27)
  @ApiProperty()
  @ValidateIf((o) => o.isAllCollection === true || o.chainId !== undefined)
  @QueryChainId({ optional: false })
  chainId: ChainId;

  // G1: the value selects a table; only the enum's values are accepted
  // (CollectionService maps them to table names through TRADING_BOARD_TABLE).
  @ApiProperty({ enum: TimeRange })
  @IsIn(Object.values(TimeRange))
  timeRange: TimeRange;

  @ApiProperty({ required: false, default: 20 })
  @QueryLimit()
  limit: number;

  @ApiProperty({ default: 1 })
  @QueryPage()
  page: number;

  @ApiProperty()
  @BooleanField() // U20: true / false / 1 / 0, else a 400
  isAllCollection?: boolean;
}

/** `GET collections/order/floor-price` */
export class CollectionFloorPriceQueryDTO {
  @ApiProperty()
  @QueryAddress()
  contractAddress: string;

  @ApiProperty()
  @QueryChainId({ optional: false })
  chainId: ChainId;
}
