import { ChainId } from '@/common/utils/types';
import { LowerCaseAddress } from '@/common/validators/safe-transforms';
import {
  IsNotEmpty,
  IsString,
  IsEthereumAddress,
  IsNumberString,
  IsOptional,
  IsArray,
  ArrayMaxSize,
} from 'class-validator';
import { QueryText, QueryUuid } from '@/common/validators/query-fields';

export class GetTraitDTO {
  @IsNotEmpty()
  @IsNumberString()
  readonly chainId: ChainId;

  @LowerCaseAddress() // U12: was value.toLowerCase() on any value
  readonly collectionAddress: string;
}

export class GetTraitsListDTO {
  @QueryText()
  @IsOptional()
  readonly collectionSlug: string;

  @QueryUuid()
  @IsOptional()
  readonly collectionId: string;

  @IsArray()
  @IsOptional()
  @ArrayMaxSize(100) // R16
  @IsEthereumAddress({ each: true })
  readonly ownerAddresses?: string[];
}

export class GetTraitsTFDTO {
  @IsString()
  @IsOptional()
  readonly collectionSlug?: string[];

  @IsString()
  @IsOptional()
  readonly traitType?: string;

  @IsString()
  @IsOptional()
  readonly value?: string;

  @IsEthereumAddress()
  @IsOptional()
  readonly ownerAddress?: string;
}
