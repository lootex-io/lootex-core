import { Controller, Inject, Get } from '@nestjs/common';
import {
  HealthCheckService,
  SequelizeHealthIndicator,
  HealthCheck,
  MicroserviceHealthIndicator,
  HealthIndicatorFunction,
} from '@nestjs/terminus';
import { RedisOptions, Transport } from '@nestjs/microservices';
import { ReadOnly } from '@/common/decorators/http-safety.decorator';
import { healthRedisPingOptions } from '@/core/clients/redis-clients';

@Controller('health')
export class HealthController {
  private healthCheckList: HealthIndicatorFunction[] = [];

  constructor(
    @Inject('DB_CHECK_ENABLED') private dbCheck: boolean,
    @Inject('REDIS_CHECK_ENABLED') private redisCheck: boolean,
    @Inject('REDIS_HOST') private redisHost: string,
    @Inject('REDIS_PORT') private redisPort: number,
    @Inject('REDIS_PASSWORD') private redisPassword: string,

    private health: HealthCheckService,
    private sequelize: SequelizeHealthIndicator,
    private microservice: MicroserviceHealthIndicator,
  ) {
    if (this.dbCheck) {
      this.healthCheckList.push(() => this.sequelize.pingCheck('sequelize'));
    }
    if (this.redisCheck) {
      this.healthCheckList.push(() =>
        // review 8, A1: one attempt, 1 s (core/clients/redis-clients.ts)
        this.microservice.pingCheck<RedisOptions>('redis', {
          transport: Transport.REDIS,
          ...healthRedisPingOptions({
            host: this.redisHost,
            port: Number(this.redisPort) || 6379,
            password: this.redisPassword || undefined,
          }),
        } as any),
      );
    }
  }

  @Get()
  @ReadOnly()
  @HealthCheck()
  check() {
    return this.health.check(this.healthCheckList);
  }
}
