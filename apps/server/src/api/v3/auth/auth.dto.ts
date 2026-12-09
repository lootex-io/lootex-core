import {
  IsNotEmpty,
  IsEnum,
  IsOptional,
  IsNumber,
  IsString,
  IsBoolean,
  IsEthereumAddress,
  MaxLength,
} from 'class-validator';
import { Transform } from 'class-transformer';
import { lowerCaseString } from '@/common/validators/safe-transforms';
import {
  AuthSupportedChainFamily,
  AuthSupportedAddress,
  AuthSupportedWalletProviderEnum,
  AuthSupportedWalletTransport,
} from './auth.interface';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

// U12: one lower-casing helper for every DTO (a non-string is a 400)
const toLowerCaseAddress = lowerCaseString;

export class AccountAuthBaseDto {
  // @dev chainFamily: only ETH (EVM) is supported
  @ApiPropertyOptional({
    example: AuthSupportedChainFamily.ETH,
    enum: AuthSupportedChainFamily,
    description: 'Chain family',
  })
  @IsOptional()
  @IsEnum(AuthSupportedChainFamily)
  chainFamily: AuthSupportedChainFamily = AuthSupportedChainFamily.ETH;

  @ApiProperty({
    example: '0x8DF0bDf72220aa4ac77cef375c2210b134Bd9e56',
    description: 'Wallet address',
  })
  @Transform(toLowerCaseAddress)
  @IsNotEmpty()
  @IsEthereumAddress()
  address: AuthSupportedAddress;

  // @dev provider: detected/selected wallet provider from front-end
  @ApiPropertyOptional({
    example: AuthSupportedWalletProviderEnum.METAMASK_INJECTED,
    enum: AuthSupportedWalletProviderEnum,
  })
  @IsOptional()
  @IsEnum(AuthSupportedWalletProviderEnum)
  provider: AuthSupportedWalletProviderEnum =
    AuthSupportedWalletProviderEnum.COMPATIBLE_INJECTED;

  // @dev transport: detected wallet transport
  @ApiPropertyOptional({
    example: AuthSupportedWalletTransport.INJECTED,
    enum: AuthSupportedWalletTransport,
  })
  @IsOptional()
  @IsEnum(AuthSupportedWalletTransport)
  transport: AuthSupportedWalletTransport =
    AuthSupportedWalletTransport.INJECTED;

  // @dev chainId: accepted for compatibility, the configured chain is always used
  @ApiPropertyOptional({
    example: 1,
    required: false,
  })
  @IsOptional()
  @IsNumber()
  chainId?: number;

  // @dev message: the EIP-4361 challenge from GET challenge/get, exactly as signed
  @ApiProperty({
    description:
      'The `challenge` returned by GET challenge/get, unchanged (EIP-4361 message)',
  })
  @IsNotEmpty()
  @IsString()
  @MaxLength(2000)
  message: string;

  // @dev signature: personal_sign signature of `message`
  @ApiProperty()
  @IsNotEmpty()
  @IsString()
  signature: string;

  // @dev isErc1271Wallet: accepted for compatibility, contract wallets are detected
  @ApiPropertyOptional({
    example: false,
  })
  @IsOptional()
  @IsBoolean()
  isErc1271Wallet?: boolean = false;
}

export class GetChallengeDto {
  @ApiPropertyOptional({
    example: AuthSupportedChainFamily.ETH,
    enum: AuthSupportedChainFamily,
    description: 'Chain family',
  })
  @IsOptional()
  @IsEnum(AuthSupportedChainFamily)
  chainFamily: AuthSupportedChainFamily = AuthSupportedChainFamily.ETH;

  @ApiProperty({
    example: '0x8DF0bDf72220aa4ac77cef375c2210b134Bd9e56',
    description: 'Wallet address',
  })
  @Transform(toLowerCaseAddress)
  @IsNotEmpty()
  @IsEthereumAddress()
  address: string;
}
