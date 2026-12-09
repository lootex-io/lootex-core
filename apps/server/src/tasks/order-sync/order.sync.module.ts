import { Module } from '@nestjs/common';
import { ScheduleModule } from '@nestjs/schedule';
import { OrderModule } from '@/api/v3/order/order.module';
import { entities } from '@/model/entities';
import { SequelizeModule } from '@nestjs/sequelize';
import { OrderTasksService } from './order.sync.service';
import { LibsService } from '@/common/libs/libs.service';
import { CoreModule } from '@/core/core.module';
import { OrderConsumer } from '@/tasks/order-sync/consumer/order-consumer';
import { OrderShapeSweepService } from '@/core/order-shape/order-shape-sweep.service';
import { StartupJobsController } from '@/core/startup-jobs/startup-jobs.controller';

@Module({
  imports: [
    CoreModule.forRoot(),
    ScheduleModule.forRoot(),
    OrderModule,
    SequelizeModule.forFeature(entities),
  ],
  // OrderShapeSweepService: the start-up jobs (signed item order repair,
  // hash check, shape sweep, ...), retried until done (review 8 Z5);
  // StartupJobsController: their operator view
  controllers: [StartupJobsController],
  providers: [LibsService, OrderTasksService, OrderConsumer, OrderShapeSweepService],
})
export class OrderSyncModule {}
