import { Module } from '@nestjs/common';
import { ScheduleModule } from '@nestjs/schedule';
import { entities } from '@/model/entities';
import { SequelizeModule } from '@nestjs/sequelize';
import { CollectionModule } from '@/api/v3/collection/collection.module';
import { sequelizeProvider } from '@/model/providers';
import { CoreModule } from '@/core/core.module';
import { CollectionTradingDataService } from './collection-trading-data.service';

@Module({
  imports: [
    CoreModule.forRoot(),
    ScheduleModule.forRoot(),
    CollectionModule,
    SequelizeModule.forFeature(entities),
  ],
  providers: [CollectionTradingDataService, sequelizeProvider],
})
export class CollectionTradingDataModule { }
