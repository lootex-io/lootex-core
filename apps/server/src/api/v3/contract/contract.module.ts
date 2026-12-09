import { LibsService } from '@/common/libs/libs.service';
import { TraitService } from '@/api/v3/trait/trait.service';
import { Module } from '@nestjs/common';

import { AssetService } from '@/api/v3/asset/asset.service';
import { ContractController } from '@/api/v3/contract/contract.controller';
import { ContractService } from '@/api/v3/contract/contract.service';
import { ConfigurationService } from '@/configuration/configuration.service';
import { CollectionService } from '@/api/v3/collection/collection.service';
import { providers } from '@/model/providers';
import { AssetExtraService } from '@/api/v3/asset/asset-extra.service';
import { entities } from '@/model/entities';
import { SequelizeModule } from '@nestjs/sequelize';
import {
  CreatorFeeRecipientStartupCheck,
  ServiceFeeRecipientBootCheck,
} from '@/configuration/marketplace-contracts';


@Module({
  imports: [SequelizeModule.forFeature(entities)],
  controllers: [ContractController],
  providers: [
    AssetService,
    AssetExtraService,
    ContractService,
    ConfigurationService,
    TraitService,
    LibsService,
    CollectionService,
    // review 4 (W8): SERVICE_FEE_ADDRESS is not the wrapped native token
    // (needs the database, so it runs at API start, not at config load)
    ServiceFeeRecipientBootCheck,
    // review 6, decision 58: a stored creator fee recipient the deny-list
    // refuses switches that collection's fee off and is reported
    CreatorFeeRecipientStartupCheck,

    ...providers,
  ],
})
export class ContractModule { }
