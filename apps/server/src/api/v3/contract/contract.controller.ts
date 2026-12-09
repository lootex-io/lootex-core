import {
  Controller,
  Get,
  Param,
  HttpException,
  UseInterceptors,
  Query,
} from '@nestjs/common';

import {
  ContractAssetsQueryDTO,
  ContractAssetsParamsDTO,
  ContractAddressParamsDTO,
} from '@/api/v3/contract/contract.dto';
import { ContractService } from '@/api/v3/contract/contract.service';
import { AssetService } from '@/api/v3/asset/asset.service';
import { ContractOneResponse } from '@/api/v3/contract/contract.interface';
import { AssetList } from '@/api/v3/asset/asset.interceptor';
import { AssetListResponse } from '@/api/v3/asset/asset.interface';
import { ApiCookieAuth, ApiTags } from '@nestjs/swagger';
import { ReadOnly } from '@/common/decorators/http-safety.decorator';

@ApiTags('Contract')
@ApiCookieAuth()
@Controller('api/v3')
export class ContractController {
  constructor(
    private readonly contractService: ContractService,
    private readonly assetService: AssetService,
  ) {}

  // R20: GET contracts/clean-repeat (deleted duplicate contracts and their
  // assets for any visitor) was removed; public-endpoints.spec.ts keeps it out.

  // Review 8 (Z8): declared BEFORE `contracts/:chainId/:contractAddress`.
  // Express matches in registration order, and that route also matches
  // `contracts/<address>/all-assets` (chainId = the address): every request
  // to this one was a 400 from the other route's DTO
  // (route-shadowing.spec.ts).
  @Get('contracts/:contractAddress/all-assets')
  @ReadOnly()
  @UseInterceptors(AssetList)
  async getContractAssets(
    @Query() query: ContractAssetsQueryDTO,
    @Param() params: ContractAddressParamsDTO,
  ): Promise<AssetListResponse> {
    try {
      const { rows: existAssets, count: existAssetsTotal } =
        await this.assetService.getAssetsByContractAddress({
          ...params,
          ...query,
        });

      return {
        rows: existAssets,
        count: existAssetsTotal,
      };
    } catch (err) {
      throw err; // never err.message (review 3)
    }
  }

  @Get('contracts/:chainId/:contractAddress')
  @ReadOnly()
  async getContractInfo(
    @Param() params: ContractAssetsParamsDTO,
  ): Promise<ContractOneResponse> {
    try {
      return await this.contractService.findOne(
        params.chainId,
        params.contractAddress,
      );
    } catch (err) {
      throw err; // never err.message (review 3)
    }
  }
}
