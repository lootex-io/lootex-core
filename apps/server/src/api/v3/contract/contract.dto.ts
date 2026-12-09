import { IsTraitQuery, parseJsonQuery } from '@/common/validators/query-shapes';
import { IsInt, IsOptional } from 'class-validator';
import { QueryAddress, QueryChainId, QueryLimit,
  QueryPage } from '@/common/validators/query-fields';
import { Transform } from 'class-transformer';
import { ChainId } from '@/common/utils/types';
import { TraitQuery } from '@/api/v3/trait/trait.interface';
import { ApiProperty } from '@nestjs/swagger';

export class ContractAssetsQueryDTO {
  @ApiProperty()
  @QueryChainId({ optional: false })
  chainId: ChainId;

  @ApiProperty({ required: false, default: 20 })
  @QueryLimit()
  limit: number;

  @ApiProperty({ default: 1 })
  @QueryPage()
  page: number;

  @ApiProperty({ required: false })
  @IsOptional()
  @Transform(parseJsonQuery)
  @IsTraitQuery()
  traits: TraitQuery;
}

/** `contracts/:contractAddress/all-assets` (the chain id is a query parameter) */
export class ContractAddressParamsDTO {
  @ApiProperty()
  @QueryAddress()
  contractAddress: string;
}

/** `contracts/:chainId/:contractAddress` */
export class ContractAssetsParamsDTO extends ContractAddressParamsDTO {
  @ApiProperty()
  @QueryChainId({ optional: false })
  chainId: ChainId;
}
