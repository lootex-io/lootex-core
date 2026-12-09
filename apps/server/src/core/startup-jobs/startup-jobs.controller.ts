import { Controller, Get, UseGuards } from '@nestjs/common';
import { InjectModel } from '@nestjs/sequelize';
import { ApiTags } from '@nestjs/swagger';
import { SeaportOrder } from '@/model/entities';
import { OperatorTokenGuard } from '@/common/guards/operator-token.guard';
import { ReadOnly } from '@/common/decorators/http-safety.decorator';
import { readStartupJobStatus } from './startup-job-runner';

/**
 * Review 8, Z5 (class rule A4): the operator view of the start-up jobs
 * (core/startup-jobs/startup-job-runner.ts): one row per job of table
 * `startup_job` (state pending / running / done / failed, attempts, the last
 * run's progress counts, its start / end and which process ran it) and the
 * count of signed item order searches still deferred / alerted. Read-only,
 * two SELECTs, no request parameter. Operators only (S19): 404 unless
 * OPERATOR_TOKEN is set, then the token in X-Operator-Token. Error texts
 * are cut and their URLs removed.
 */
@ApiTags('Operator')
@Controller('api/v3')
export class StartupJobsController {
  constructor(
    @InjectModel(SeaportOrder)
    private readonly seaportOrderRepository: typeof SeaportOrder,
  ) {}

  @UseGuards(OperatorTokenGuard)
  @Get('operator/startup-jobs')
  @ReadOnly()
  async getStartupJobs() {
    return readStartupJobStatus(this.seaportOrderRepository.sequelize);
  }
}
