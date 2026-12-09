import { Logger } from '@nestjs/common';
import '@/configuration/configuration.module'; // loads configs/.env before anything reads process.env
import { NestFactory } from '@nestjs/core';
import { EventPollerModule } from './microservice/event-poller/event-poller.module';
import { EventPollerService } from './microservice/event-poller/event-poller.service';
import { ConfigurationService } from './configuration';
import { AppLogger } from '@/core/log/app-log';
import {
  RedactingConsoleLogger,
  installProcessErrorRedaction,
  redactedErrorText,
} from '@/core/log/process-logging';
import { enforceRedactionSelfTest } from '@/core/log/redaction-self-test';

// review 4 U21: every line of this process is redacted (core/log): Node's own
// crash output, the logs buffered while the app is created, and (after
// useLogger) everything through AppLogger / pino
installProcessErrorRedaction('event-poller');

async function bootstrap() {
  // review 6 (X1 / X10): log redaction proven on this process's secrets first
  enforceRedactionSelfTest('event-poller');
  const app = await NestFactory.create(EventPollerModule, {
    bufferLogs: true,
    logger: new RedactingConsoleLogger(),
  });
  const configService: ConfigurationService = app.get(ConfigurationService);
  app.useLogger(app.get(AppLogger));
  app.enableShutdownHooks();

  const port = configService.get<number>('EVENT_POLLER_PORT');
  await app.listen(port);

  const eventPollerService = app.get(EventPollerService);
  eventPollerService.setEvmPollTasks();
}

bootstrap().catch((err) => {
  new Logger('bootstrap').error(`Seaport event poller failed to start: ${redactedErrorText(err)}`);
  process.exit(1);
});
