import { Logger } from '@nestjs/common';
import '@/configuration/configuration.module'; // loads configs/.env before anything reads process.env
import { NestFactory } from '@nestjs/core';
import { EventPollerNftTransferModule } from './microservice/event-poller-nft-transfer/event-poller-nft-transfer.module';
import { EventPollerNftTransferService } from './microservice/event-poller-nft-transfer/event-poller-nft-transfer.service';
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
installProcessErrorRedaction('event-poller-nft-transfer');

async function bootstrap() {
    // review 6 (X1 / X10): log redaction proven on this process's secrets first
    enforceRedactionSelfTest('event-poller-nft-transfer');
    const app = await NestFactory.create(EventPollerNftTransferModule, {
        bufferLogs: true,
        logger: new RedactingConsoleLogger(),
    });
    const configService: ConfigurationService = app.get(ConfigurationService);
    app.useLogger(app.get(AppLogger));
    app.enableShutdownHooks();

    const port = configService.get<number>('EVENT_POLLER_NFT_PORT');
    await app.listen(port);

    const eventPollerService = app.get(EventPollerNftTransferService);
    eventPollerService.setEvmPollTasks();
}

bootstrap().catch((err) => {
  new Logger('bootstrap').error(`NFT transfer poller failed to start: ${redactedErrorText(err)}`);
  process.exit(1);
});
