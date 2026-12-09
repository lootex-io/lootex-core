import { PipeTransform } from '@nestjs/common';
import { parseBoolean } from './safe-transforms';

/**
 * Review 4, U20: a single query parameter read as a boolean
 * (`@Query('force', QueryBoolPipe) force?: boolean`). A raw `@Query` typed
 * `boolean` is still the string from the URL, so `?force=false` was truthy.
 *
 * One rule with the DTO booleans (`BooleanField()` / `parseBoolean`,
 * common/validators/safe-transforms.ts): true / false / 1 / 0 → boolean,
 * missing or '' → undefined (the handler's default applies), anything else
 * → 400. query-bool.pipe.spec.ts fails on a raw boolean `@Query('…')` of any
 * controller without it.
 */
export class QueryBoolPipe implements PipeTransform<unknown, boolean | undefined> {
  private readonly parse = parseBoolean();

  transform(value: unknown): boolean | undefined {
    return this.parse({ value, key: 'query parameter' });
  }
}
