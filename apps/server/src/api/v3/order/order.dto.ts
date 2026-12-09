import { AssetEventCategory } from '@/api/v3/asset/asset.interface';
import { TraitQuery } from '@/api/v3/trait/trait.interface';
import { SUPPORT_CHAIN_ID_REGEX } from '@/common/utils/constants';
import {
  IsNotEmpty,
  IsInt,
  IsString,
  IsNumberString,
  Min,
  Max,
  Matches,
  IsEthereumAddress,
  IsOptional,
  IsArray,
  IsIn,
  ValidateNested,
  ArrayMinSize,
  ArrayMaxSize,
  ValidateBy,
  IsBoolean,
  IsISO8601,
  MaxLength,
  IsObject,
} from 'class-validator';
import { applyDecorators } from '@nestjs/common';
import {
  QueryAddress,
  QueryLimit,
  QueryPage,
  QueryText,
  QueryUintString,
} from '@/common/validators/query-fields';
import {
  isCanonicalUint256Decimal,
  isUint256Salt,
} from '@/core/order-state/canonical-uint';
import { Transform, Type } from 'class-transformer';
import { ChainId } from '@/common/utils/types';
import { Category, OfferType } from '@/api/v3/order/order.interface';
import { EnumField } from '@/api/v3/order/enum-field';

/** the categories a request may name (Category also has collection_offer, never sent) */
const CATEGORY_FIELD_VALUES = [
  Category.LISTING,
  Category.OFFER,
  Category.AUCTION,
  Category.BUNDLE,
  Category.OTHER,
] as const;
const OFFER_TYPE_FIELD_VALUES = [OfferType.NORMAL, OfferType.COLLECTION, OfferType.SPECIFY] as const;
import { getAddress } from 'ethers/lib/utils';
import { ApiProperty } from '@nestjs/swagger';
import {
  ORDER_SORT_KEYS,
  ORDER_SORT_MAX_KEYS,
  OrderSortKey,
  toOrderSortKeys,
} from '@/api/v3/order/order-sort';
import { IsTraitQuery, parseJsonQuery } from '@/common/validators/query-shapes';
import { QueryPrice, QueryPriceRange } from '@/common/validators/price-field';
import {
  BooleanField,
  LowerCaseAddress,
  lowerCaseAddressList,
} from '@/common/validators/safe-transforms';
import {
  ALLOWED_ORDER_TYPES,
  MAX_CONSIDERATION_ITEMS,
} from '@/core/order-shape/order-shape';

/** T8: a stored counter is the canonical unsigned decimal (core/order-state/canonical-uint.ts) */
const IsCanonicalUint256 = () =>
  ValidateBy({
    name: 'isCanonicalUint256',
    validator: {
      validate: (value) => isCanonicalUint256Decimal(value),
      defaultMessage: (args) =>
        `${args?.property} must be an unsigned decimal integer below 2^256 without sign or leading zeros`,
    },
  });

/** T8: a salt is a uint256, decimal or 0x-hex (core/order-state/canonical-uint.ts) */
const IsUint256Salt = () =>
  ValidateBy({
    name: 'isUint256Salt',
    validator: {
      validate: (value) => isUint256Salt(value),
      defaultMessage: (args) =>
        `${args?.property} must be a uint256: a decimal without sign or leading zeros, or 0x and 1-64 hex digits`,
    },
  });

/**
 * Query fields of GET orders / orders/history / received-offer (W1 handoff
 * item 5, e2e/tests/21-hostile-input.test.ts): every value that is not of
 * the field's shape is a 400 from the validation pipe, never a database
 * error later. Transforms never throw.
 */
const SECONDS = /^[0-9]{1,12}$/;
/** unix seconds as digits -> number */
const QuerySeconds = () =>
  applyDecorators(
    IsOptional(),
    Transform(({ value }) =>
      typeof value === 'string' && SECONDS.test(value) ? Number(value) : value,
    ),
    IsInt(),
    Min(0),
  );
/** true / false / 1 / 0 -> boolean, else a 400 (common/validators/safe-transforms.ts) */
const QueryBool = () => BooleanField();
/** a small count of days, digits -> number */
const QueryDays = () =>
  applyDecorators(
    IsOptional(),
    Transform(({ value }) =>
      typeof value === 'string' && /^[0-9]{1,5}$/.test(value) ? Number(value) : value,
    ),
    IsInt(),
    Min(1),
    Max(3650),
  );

/** Checksums an address; leaves anything else alone for @IsEthereumAddress to refuse. */
const checksum = ({ value }: { value: unknown }) => {
  try {
    return getAddress(value as string);
  } catch {
    return value;
  }
};

// Every nested item is validated (R6): an itemType that is not an integer 0-5
// (e.g. the string "2") used to slip past every `=== 2` check. The full shape
// rules are core/order-shape/order-shape.ts, applied by OrderService.
export class OfferDTO {
  @ApiProperty()
  @IsNotEmpty()
  @IsInt()
  @IsIn([0, 1, 2, 3, 4, 5])
  itemType: number;

  @ApiProperty()
  @IsNotEmpty()
  @IsEthereumAddress()
  @Transform(checksum)
  token: string;

  @ApiProperty()
  @IsNotEmpty()
  @IsNumberString()
  identifierOrCriteria: string;

  @ApiProperty()
  @IsNotEmpty()
  @IsNumberString()
  startAmount: string;

  @ApiProperty()
  @IsNotEmpty()
  @IsNumberString()
  endAmount: string;
}

export class ConsiderationDTO extends OfferDTO {
  @ApiProperty()
  @IsNotEmpty()
  @IsEthereumAddress()
  @Transform(checksum)
  recipient: string;
}
export class CreateOrderDTO {
  @ApiProperty()
  @IsNotEmpty()
  @LowerCaseAddress() // U12: was `offerer.toLowerCase()` on any JSON value (500)
  readonly offerer: string;

  @ApiProperty({
    type: [OfferDTO],
  })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(1)
  @ValidateNested({ each: true })
  @Type(() => OfferDTO)
  readonly offer: OfferDTO[];

  @ApiProperty({
    type: [ConsiderationDTO],
  })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(MAX_CONSIDERATION_ITEMS)
  @ValidateNested({ each: true })
  @Type(() => ConsiderationDTO)
  readonly consideration: ConsiderationDTO[];

  @ApiProperty()
  @IsNotEmpty()
  @IsString()
  readonly signature: string;

  @ApiProperty()
  @IsNotEmpty()
  @IsString()
  readonly hash: string;

  @ApiProperty({ enum: CATEGORY_FIELD_VALUES })
  // the client sends LISTING / OFFER (single order) or listing (bulk)
  @EnumField(Category, CATEGORY_FIELD_VALUES, { optional: false })
  readonly category: Category;

  @ApiProperty()
  @IsNotEmpty()
  @IsInt()
  @IsIn(ALLOWED_ORDER_TYPES as number[])
  readonly orderType: number;

  @ApiProperty()
  @IsNotEmpty()
  @IsNumberString()
  readonly startTime: number;

  @ApiProperty()
  @IsNotEmpty()
  @IsNumberString()
  readonly endTime: number;

  @ApiProperty()
  @IsNotEmpty()
  @IsInt()
  readonly totalOriginalConsiderationItems: number;

  @ApiProperty()
  @IsString()
  readonly zone: string;

  @ApiProperty()
  @IsString()
  readonly zoneHash: string;

  // T8 (review 3): the canonical unsigned decimal only (@IsNumberString let
  // "-0" / "+0" through, which then escaped CounterIncremented's cancel)
  @ApiProperty({ example: '0' })
  @IsNotEmpty()
  @IsCanonicalUint256()
  readonly counter: string;

  @ApiProperty()
  @IsString()
  readonly conduitKey: string;

  @ApiProperty({ description: 'uint256: decimal, or 0x and 1-64 hex digits' })
  @IsNotEmpty()
  @IsUint256Salt()
  readonly salt: string;

  @ApiProperty()
  @IsNotEmpty()
  @LowerCaseAddress() // U12
  readonly exchangeAddress: string;

  @ApiProperty()
  @IsNotEmpty()
  @IsString()
  @Matches(SUPPORT_CHAIN_ID_REGEX)
  readonly chainId: ChainId;

  @ApiProperty()
  @IsString()
  @IsOptional()
  readonly message: string;
}

/** GET orders answers at most this many orders per page (R16) */
export const ORDER_LIST_MAX_LIMIT = 100;

export class GetOrderDTO {
  @ApiProperty({
    required: false,
    description: 'Seaport getHash() generated hash',
  })
  @IsOptional()
  @IsString()
  @Matches(/^0x[0-9a-fA-F]{64}$/)
  readonly hash?: string;

  @ApiProperty({
    required: false,
    description: 'Seaport getHash() generated hash',
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(ORDER_LIST_MAX_LIMIT)
  @Matches(/^0x[0-9a-fA-F]{64}$/, { each: true })
  readonly hashes?: string[];

  @ApiProperty({ required: false, description: 'the order maker' })
  @IsOptional()
  @IsEthereumAddress()
  readonly offerer?: string;

  @ApiProperty({ required: false, description: 'the order maker' })
  @IsOptional()
  @QueryText(64)
  readonly offererUsername?: string;

  @IsOptional()
  @IsEthereumAddress()
  // seaport_order 沒有這個欄位 要去 seaport_order_history 撈嗎?
  readonly fulfiller?: string;

  @ApiProperty({
    required: false,
    description: 'order include NFT contract address',
  })
  @IsEthereumAddress()
  @IsOptional()
  readonly contractAddress?: string;

  @ApiProperty({
    required: false,
    description: 'order include NFT contract address and tokenId',
  })
  @IsOptional()
  @QueryUintString()
  readonly tokenId?: string;

  @ApiProperty({
    required: false,
    description: 'order include NFT contract address and tokenId',
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(ORDER_LIST_MAX_LIMIT)
  @Matches(/^(0|[1-9][0-9]{0,77})$/, { each: true }) // canonical, as QueryUintString (W8 H3)
  readonly tokenIds?: string[];

  @ApiProperty({
    required: false,
    example: '{"stringTraits": {"Clothing": ["Low Cut Vest Yellow"]}}',
  })
  @Transform(parseJsonQuery)
  @IsOptional()
  @IsTraitQuery()
  traits?: TraitQuery;

  @ApiProperty({ required: false })
  @IsString()
  @IsOptional()
  @Matches(SUPPORT_CHAIN_ID_REGEX)
  readonly chainId?: ChainId;

  @ApiProperty({
    required: false,
    enum: CATEGORY_FIELD_VALUES,
  })
  // X23: LISTING / listing / OFFER / offer; anything else is a 400 (it was dropped)
  @EnumField(Category, CATEGORY_FIELD_VALUES, { optional: true })
  readonly category?: Category;

  @ApiProperty({
    required: false,
    enum: OfferType,
  })
  // X23: the client's `Collection` was dropped (looked up by key); now
  // Normal / Collection / Specify in any case, anything else a 400
  @EnumField(OfferType, OFFER_TYPE_FIELD_VALUES, { optional: true })
  readonly offerType?: OfferType;

  @IsOptional()
  @Transform(({ value }) =>
    typeof value === 'string' && /^[0-9]$/.test(value) ? Number(value) : value,
  )
  @IsInt()
  @IsIn([0, 1, 2, 3, 4, 5])
  readonly orderType?: number;

  @ApiProperty({ required: false, description: 'order start time < ?' })
  @QuerySeconds()
  readonly startTimeLt?: number;

  @ApiProperty({ required: false, description: 'order start time > ?' })
  @QuerySeconds()
  readonly startTimeGt?: number;

  @ApiProperty({ required: false, description: 'order start time <= ?' })
  @QuerySeconds()
  readonly endTimeLt?: number;

  @ApiProperty({ required: false, description: 'order start time >= ?' })
  @QuerySeconds()
  readonly endTimeGt?: number;

  @ApiProperty({
    required: false,
    description: 'the Seaport address used for the order',
  })
  @IsOptional()
  @QueryAddress()
  readonly exchangeAddress?: string;

  @ApiProperty({ required: false })
  @QueryBool()
  readonly isFillable?: boolean;

  @ApiProperty({ required: false })
  @QueryBool()
  readonly isCancelled?: boolean;

  @ApiProperty({ required: false })
  @QueryBool()
  readonly isExpired?: boolean;

  @ApiProperty({ required: false })
  @QueryBool()
  readonly isFulfilled?: boolean;

  @ApiProperty({
    required: false,
    description: 'the currency symbol used for the order',
  })
  @IsOptional()
  @QueryText(32)
  readonly currencySymbol?: string;

  @ApiProperty({ required: false })
  @QueryPrice()
  readonly priceGt?: string;

  @ApiProperty({ required: false })
  @QueryPrice()
  readonly priceGte?: string;

  @ApiProperty({ required: false })
  @QueryPrice()
  readonly priceLt?: string;

  @ApiProperty({ required: false })
  @QueryPrice()
  readonly priceLte?: string;

  @ApiProperty({ required: false, description: 'low,high' })
  @QueryPriceRange()
  readonly priceBetween?: string;

  @ApiProperty({ required: false, description: 'low,high' })
  @QueryPriceRange()
  readonly priceNotBetween?: string;

  @ApiProperty({
    required: false,
    description: `sorts, in order: keys out of ${ORDER_SORT_KEYS.join(', ')}; also accepted as [attribute, direction] pairs`,
  })
  @IsOptional()
  @Transform(({ value }) => toOrderSortKeys(value))
  @IsArray()
  @ArrayMaxSize(ORDER_SORT_MAX_KEYS)
  @IsIn(ORDER_SORT_KEYS, { each: true }) // S1: never free-form into Sequelize `order`
  readonly sortBy?: OrderSortKey[];

  @ApiProperty({ required: false, default: 20, maximum: ORDER_LIST_MAX_LIMIT })
  @QueryLimit(ORDER_LIST_MAX_LIMIT) // R16
  limit?: number;

  @ApiProperty({ default: 1 })
  @QueryPage()
  page?: number;
}

export class GetOrderHistoryDTO {
  @ApiProperty({
    required: false,
  })
  @IsOptional()
  @QueryAddress()
  readonly contractAddress?: string;

  @ApiProperty({
    required: false,
  })
  @IsOptional()
  @QueryUintString()
  readonly tokenId?: string;

  @ApiProperty({
    required: false,
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @IsIn(Object.values(AssetEventCategory), { each: true })
  readonly category?: AssetEventCategory[];

  @ApiProperty({
    required: false,
  })
  @IsOptional()
  @QueryAddress()
  readonly fromAddress?: string;

  @ApiProperty({
    required: false,
  })
  @IsOptional()
  @QueryAddress()
  readonly toAddress?: string;

  @ApiProperty({
    required: false,
  })
  @IsOptional()
  @QueryAddress()
  readonly userAddress?: string;

  @ApiProperty({
    required: false,
  })
  @QueryDays()
  readonly recentDays?: number;

  @ApiProperty({
    required: false,
    description: 'ISO 8601 date-time',
  })
  @IsOptional()
  @IsISO8601({ strict: true })
  @MaxLength(40)
  readonly startTimeLt?: string;

  @ApiProperty({
    required: false,
    description: 'ISO 8601 date-time',
  })
  @IsOptional()
  @IsISO8601({ strict: true })
  @MaxLength(40)
  readonly startTimeGt?: string;

  @ApiProperty({ required: false })
  @IsString()
  @IsOptional()
  @Matches(SUPPORT_CHAIN_ID_REGEX)
  readonly chainId?: ChainId;

  @ApiProperty({
    required: false,
  })
  @IsOptional()
  @IsString()
  @Matches(/^[0-9]$/)
  platformType?: string;

  @ApiProperty({ required: false, default: 20 })
  @QueryLimit()
  limit: number;

  @ApiProperty({ default: 1 })
  @QueryPage()
  page: number;
}

export class GetAccountOrderReceiveDTO {
  @ApiProperty({
    required: false,
  })
  // U12: was `address.toLowerCase()` on every element (an object element: 500)
  @Transform(lowerCaseAddressList)
  @IsOptional()
  @IsEthereumAddress({ each: true })
  @IsArray()
  @ArrayMaxSize(20)
  readonly userAddress?: string[];

  @ApiProperty({
    required: false,
  })
  @IsOptional()
  @QueryText(64)
  readonly username?: string;

  @ApiProperty({
    required: false,
    enum: OfferType,
  })
  // X23: the client's `Collection` was dropped (looked up by key); now
  // Normal / Collection / Specify in any case, anything else a 400
  @EnumField(OfferType, OFFER_TYPE_FIELD_VALUES, { optional: true })
  readonly offerType?: OfferType;

  @ApiProperty({
    required: false,
  })
  @QueryDays()
  readonly recentDays?: number;

  @ApiProperty({ required: false })
  @IsString()
  @IsOptional()
  @Matches(SUPPORT_CHAIN_ID_REGEX)
  readonly chainId?: ChainId;

  @ApiProperty({ required: false, default: 20 })
  @QueryLimit()
  limit: number;

  @ApiProperty({ default: 1 })
  @QueryPage()
  page: number;
}

/** POST orders/certification takes at most this many orders per request */
export const CERTIFICATION_MAX_ORDERS = 50;

export class SyncOrderDTO {
  @ApiProperty()
  @IsNotEmpty()
  @IsString()
  @Matches(/^0x[0-9a-fA-F]{64}$/)
  readonly hash: string;

  @ApiProperty()
  @IsNotEmpty()
  @LowerCaseAddress() // U12: GET orders/sync?exchangeAddress[]=x was a 500
  readonly exchangeAddress: string;

  @ApiProperty()
  @IsNotEmpty()
  @IsString()
  @Matches(SUPPORT_CHAIN_ID_REGEX)
  readonly chainId: ChainId;
}

export class DisableOrdersDTO {
  // ?ids=a&ids=b, ?ids[]=a or a single ?ids=a
  @ApiProperty()
  @Transform(({ value }) =>
    value === undefined || value === null
      ? value
      : (Array.isArray(value) ? value : `${value}`.split(',')).filter(
          (id) => id !== '',
        ),
  )
  @IsArray()
  @IsOptional()
  @IsString({ each: true })
  ids: string[];

  // W2 handoff: an address, not any string (the service also answers 400)
  @ApiProperty()
  @IsOptional()
  @LowerCaseAddress()
  contractAddress: string;

  @ApiProperty()
  @IsString()
  @IsOptional()
  chainId: ChainId;
}

/** the most characters of a swap field the operator log keeps (X23) */
export const SYNC_SWAP_FIELD_MAX = 80;

/** `data` of a `swap` report: what the client says it swapped (operator log only) */
export class SyncSwapDataDTO {
  @ApiProperty({ required: false })
  @IsOptional()
  @QueryText(SYNC_SWAP_FIELD_MAX)
  readonly tokenIn?: string;

  @ApiProperty({ required: false })
  @IsOptional()
  @QueryText(SYNC_SWAP_FIELD_MAX)
  readonly tokenOut?: string;

  @ApiProperty({ required: false })
  @IsOptional()
  @QueryText(SYNC_SWAP_FIELD_MAX)
  readonly amountIn?: string;

  @ApiProperty({ required: false })
  @IsOptional()
  @QueryText(SYNC_SWAP_FIELD_MAX)
  readonly amountOut?: string;
}

export const SYNC_TRANSACTION_TYPES = ['swap', 'sync'] as const;

/**
 * Body of `PUT orders/sync/:chainId/:txHash` (review 6, X23: it was an
 * interface, erased at run time, so the pipe validated nothing and any JSON
 * reached the handler). Every field is optional (the client sends no body);
 * the chain is read for the facts, this is only what the operator log says.
 *
 *   { type: 'swap', data: { tokenIn: 'MNT', tokenOut: 'FRENS', amountIn: '0.1', amountOut: '0.2' } }
 *
 * `ip` / `ipCountry` are set by the controller from the connection; a body
 * that carries them is a 400 (not declared: forbidNonWhitelisted).
 */
export class SyncTransactionDto {
  @ApiProperty({ required: false, enum: SYNC_TRANSACTION_TYPES })
  @IsOptional()
  @IsIn(SYNC_TRANSACTION_TYPES as unknown as string[])
  type?: (typeof SYNC_TRANSACTION_TYPES)[number];

  @ApiProperty({ required: false, type: SyncSwapDataDTO })
  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => SyncSwapDataDTO)
  data?: SyncSwapDataDTO;

  /** set by the controller (the connection's address), never from the body */
  ip?: string;
  /** set by the controller, never from the body */
  ipCountry?: string | null;
}
