import * as Joi from 'joi';
import { Module, Global } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { ConfigurationService } from '@/configuration/configuration.service';
import {
  FILE_SECRETS,
  OPTIONAL_FILE_SECRETS,
  resolveOptionalSecretFiles,
  resolveSecretFiles,
} from '@/configuration/secret-files';
import { enforceServiceFeeRecipient } from '@/configuration/service-fee';
import { apiPublicUrlProblems, cookieSameSiteProblems } from '@/configuration/cookie-site';
import { productionSettingProblems } from '@/configuration/production-settings';

const schema = Joi.object({
  NODE_ENV: Joi.string()
    .regex(/development|production|test/)
    .default('development'),
});

/**
 * `config` is the env file merged with the process environment. The auth
 * secrets may come from <NAME>_FILE (configuration/secret-files.ts); the
 * resolved value is written back to process.env so that env.ts (the boot
 * check) and ConfigService see the same secret. Runs once, when this module
 * is loaded (every process); a throw stops the process.
 */
export const validateConfig = (config: Record<string, any>) => {
  resolveSecretFiles(config);
  resolveOptionalSecretFiles(config);
  for (const name of [...FILE_SECRETS, ...OPTIONAL_FILE_SECRETS]) {
    if (typeof config[name] === 'string') process.env[name] = config[name];
  }
  const { error, value } = schema.validate(config, {
    abortEarly: false,
    allowUnknown: true,
  });
  if (error) throw new Error(`Config validation error: ${error.message}`);
  // review 4, U2: an unusable SERVICE_FEE_ADDRESS stops a production
  // process here, at load, before anything else starts
  enforceServiceFeeRecipient(value);
  // review 4 (orchestrator default, NOT yet confirmed by the product owner):
  // a production process needs the API's public URL (session cookie SameSite)
  const str = (key: string): string | undefined =>
    typeof value[key] === 'string' ? value[key] : undefined;
  const nodeEnv = str('NODE_ENV') ?? 'development';
  const urlProblems = [
    ...apiPublicUrlProblems(nodeEnv, str('API_PUBLIC_URL')),
    // review 5, V12: a SameSite that cannot be derived (sibling hosts under
    // a possibly public suffix) needs AUTH_COOKIE_SAMESITE, never a guess.
    // APP_URL falls back like env.appUrl() does.
    ...cookieSameSiteProblems({
      nodeEnv,
      authLocalCookie: str('AUTH_LOCAL_COOKIE'),
      appUrl: str('APP_URL') || 'http://localhost:3000',
      apiPublicUrl: str('API_PUBLIC_URL'),
      override: str('AUTH_COOKIE_SAMESITE'),
    }),
    // review 6, X13: no development default of configs/.env.example
    // (AUTH_LOCAL_COOKIE=true, ...) runs in production by accident
    ...productionSettingProblems(value),
  ];
  if (urlProblems.length > 0) {
    throw new Error(`Refusing to start in production. ${urlProblems.join('; ')}.`);
  }
  return value;
};

@Global()
@Module({
  imports: [
    ConfigModule.forRoot({
      envFilePath:
        process.env.NODE_ENV === 'test' ? 'configs/.env.test' : 'configs/.env',
      validate: validateConfig,
      isGlobal: true,
      cache: true,
    }),
  ],
  providers: [ConfigurationService],
  exports: [ConfigurationService],
})
export class ConfigurationModule {}
