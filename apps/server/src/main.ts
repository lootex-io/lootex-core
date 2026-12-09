import { Logger } from '@nestjs/common';
import '@/configuration/configuration.module'; // loads configs/.env before anything reads process.env
import { NestFactory } from '@nestjs/core';
import { Module } from '@nestjs/common';
import { AppModule } from '@/app.module';
import { OrderSyncModule } from '@/tasks/order-sync/order.sync.module';
import { CollectionTradingDataModule } from '@/tasks/collection-trading-data/collection-trading-data.module';
import * as cookieParser from 'cookie-parser';
import * as compression from 'compression';
import { ConfigService } from '@nestjs/config';
import { SwaggerModule, DocumentBuilder } from '@nestjs/swagger';
import { ExpressAdapter, NestExpressApplication } from '@nestjs/platform-express';
import { AppLogger } from '@/core/log/app-log';
import { urlencoded, json } from 'express';
import { createHttpServer } from '@/common/validators/http-input';
import { RequestValidationPipe } from '@/common/validators/request-validation.pipe';
import {
  REQUEST_BOUNDS,
  jsonBodyBoundsMiddleware,
  requestBoundsMiddleware,
} from '@/common/validators/request-bounds';
import { webcrypto } from 'node:crypto';
import { env } from '@/configuration/env';
import { allowedOrigins } from '@/configuration/app-origin';
import { enforceAuthSecrets } from '@/configuration/auth-secrets';
import {
  corsOriginCallback,
  originGuardMiddleware,
} from '@/common/guards/origin.guard';
import { trustProxySetting } from '@/common/guards/throttle';
import { CORRELATION_ID_HEADER } from '@/core/exception/all-exception.filter';
import {
  RedactingConsoleLogger,
  installProcessErrorRedaction,
  redactedErrorText,
} from '@/core/log/process-logging';
import { enforceRedactionSelfTest } from '@/core/log/redaction-self-test';

// U21 (W1 handoff H1): the API's own uncaught errors and pre-logger output
// are redacted, as the pollers' entry points do
installProcessErrorRedaction('backend-api');

// The API process also runs the background tasks, so no extra worker is needed:
// the best-order queue consumer + expired-order sweep, and the collection
// trading board refresh.
@Module({
  imports: [AppModule, OrderSyncModule, CollectionTradingDataModule],
})
class ServerModule {}

/**
 * Body size limit of JSON and form requests (review 5, V2: was 1 MB; the
 * largest legitimate body, a 50-order bulk list, is ~125 KB).
 */
const REQUEST_BODY_LIMIT = REQUEST_BOUNDS.bodyBytes;

async function bootstrap() {
  // Refuses to start with missing / short / placeholder auth secrets in
  // production, or in any mode when the API is reachable beyond loopback
  // (LISTEN_HOST, PUBLISHED_BIND_ADDRESS, APP_URL; configuration/auth-secrets.ts).
  enforceAuthSecrets();
  // Review 6 (X1 / X10): canaries built from every configured secret go
  // through the real logger path; production refuses to start when one
  // survives or the secret list can not be loaded (core/log/redaction-self-test.ts).
  enforceRedactionSelfTest('backend-api');
  // A query value is a string or a list of strings, never an object (U12:
  // `a[toString]=1` was an object whose String() threw in code that read
  // req.query; common/validators/query-string.ts). Set before anything
  // registers middleware: Express reads it once, when its router is made.
  const app = await NestFactory.create<NestExpressApplication>(
    ServerModule,
    new ExpressAdapter(createHttpServer()),
    // logs buffered during creation are flushed to this logger if it fails
    { bufferLogs: true, logger: new RedactingConsoleLogger() },
  );
  const configService: ConfigService = app.get(ConfigService);

  // Review 5, V2 / GAP 2: the first middleware. Size bounds of headers, query
  // string and declared body length, before CORS, cookies, the body parsers,
  // any regex or validator of ours reads the request
  // (common/validators/request-bounds.ts; verification/public-endpoints.md).
  app.use(requestBoundsMiddleware);

  // Browsers may call the API with the session cookie only from the allowed
  // origins (CORS_ORIGINS, default the origin of APP_URL); any other origin
  // gets no Access-Control-Allow-Origin header. Requests without an Origin
  // (curl, server-side rendering) are not affected by CORS.
  const allowed = allowedOrigins();
  app.enableCors({
    origin: corsOriginCallback(allowed),
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS', 'PATCH'],
    allowedHeaders: [
      'Content-Type',
      'Authorization',
      'X-API-KEY',
      'Accept',
      'Origin',
      'X-Requested-With',
      'X-Client-Id',
    ],
    // the id an error response carries (core/exception/all-exception.filter.ts)
    exposedHeaders: [CORRELATION_ID_HEADER],
    credentials: true,
    maxAge: 86400,
    preflightContinue: false,
    optionsSuccessStatus: 200,
  });

  app.useLogger(app.get(AppLogger));

  app.use(cookieParser(configService.get('AUTH_COOKIE_SECRET')));
  // Cross-site request forgery: state-changing or cookie-carrying requests
  // from an origin outside the allow-list are rejected before the body is
  // read (common/guards/origin.guard.ts).
  app.use(
    originGuardMiddleware(allowed, configService.get('AUTH_JWT_COOKIE_KEY'), {
      allowSameSite: env.originGuardAllowSameSite(),
    }),
  );
  // The largest legitimate body is a bulk order list (capped in
  // order.controller.ts); 1 MB holds it with room to spare (R15).
  app.use(json({ limit: REQUEST_BODY_LIMIT }));
  app.use(urlencoded({ extended: true, limit: REQUEST_BODY_LIMIT }));
  // the parsed body's shape (keys, nesting, string lengths), before the
  // validation pipe and the log ever see a key of it
  app.use(jsonBodyBoundsMiddleware);
  app.use(compression());

  // No LoggerErrorInterceptor: it handed the raw error (an RPC URL with its
  // key, SQL) to the request log. Errors are logged once, redacted, by the
  // global AllExceptionFilter (core/exception, registered in core.module.ts).
  app.enableShutdownHooks();

  // whitelist + forbidNonWhitelisted (U12: `GET accounts?foo=1` answered the
  // first account); exceptions are marked on the DTO with a reason
  // (common/validators/request-validation.pipe.ts).
  app.useGlobalPipes(new RequestValidationPipe());

  if (configService.get('NODE_ENV') !== 'production') {
    const config = new DocumentBuilder()
      .setTitle(`${env.appName()} API`)
      .setDescription('Marketplace backend API')
      .setVersion('3.0')
      .build();
    const document = SwaggerModule.createDocument(app, config);
    SwaggerModule.setup('api/doc', app, document, {
      explorer: true,
    });
  }
  // Whose X-Forwarded-For is believed when the rate limiter counts a client
  // (THROTTLER_TRUST_PROXY; default: nobody, T16; docker-compose.prod.yml sets
  // one hop for the reverse proxy). It was `1`, then private networks: any
  // client or container that reached the API directly chose its address.
  app.set('trust proxy', trustProxySetting());

  const port = configService.get<number>('PORT');

  // 在使用 Thirdweb Auth 的地方，確保 webcrypto 被正确設置
  if (!globalThis.crypto) {
    globalThis.crypto = webcrypto as Crypto;
  }

  // LISTEN_HOST (configs/.env.example: 127.0.0.1; compose: 0.0.0.0 inside the
  // container); unset = every interface, which the boot check above counts as
  // reachable from other machines.
  const listenHost = env.listenHost();
  if (listenHost) await app.listen(port, listenHost);
  else await app.listen(port);
}
bootstrap().catch((err) => {
  new Logger('bootstrap').error(
    `API failed to start: ${redactedErrorText(err)}`,
  );
  process.exit(1);
});
