import { Logger } from '@nestjs/common';
import { RefreshWrites } from '@/common/decorators/http-safety.decorator';
import {
  policyFor,
  runUnderPolicy,
} from '@/common/read-only/read-only-context';

export const JOB_WRITES_METADATA = 'bull-job-writes';

export type JobWritesDeclaration = { what: string; writes: RefreshWrites };

/**
 * What a Bull job handler (`@Process`) may write (review 5, V13). The job
 * runs under the same runtime read-only guard as a `@Refreshes` GET
 * (common/read-only/, READ_ONLY_GUARD): SQL and Redis writes outside
 * `writes` are refused (throw) or logged (log); off does nothing. A refresh
 * job is started by a public GET (`@CacheOrQueue`), so it must not write
 * more than that GET may: declare the same refreshScope minus the queue
 * part. core/bull-queue/refresh-queue.spec.ts requires it on every
 * `@Process`.
 *
 * Put it below `@Process(...)` (decorators apply bottom-up; metadata set
 * earlier on the method is copied to the wrapper anyway). A failed job is
 * logged here: refresh jobs are removed on failure (cache-or-queue).
 */
export function JobWrites(what: string, writes: RefreshWrites): MethodDecorator {
  return (target, propertyKey, descriptor: PropertyDescriptor) => {
    const original = descriptor.value as (...args: unknown[]) => unknown;
    const handler = `${target.constructor.name}.${String(propertyKey)} (bull job)`;
    const policy = policyFor({ kind: 'refreshes', what, writes }, handler);
    const logger = new Logger('JobWrites');
    const wrapped = function (this: unknown, ...args: unknown[]) {
      return runUnderPolicy(policy, async (scope) => {
        try {
          const result = await original.apply(this, args);
          if (scope?.mode === 'throw' && scope.violations.length) {
            throw new Error(
              `READ_ONLY_GUARD: ${handler} ${scope.violations.join('; ')}`,
            );
          }
          return result;
        } catch (err) {
          logger.error(`${handler} failed: ${(err as Error)?.message ?? err}`);
          throw err;
        }
      });
    };
    for (const key of Reflect.getMetadataKeys(original)) {
      Reflect.defineMetadata(key, Reflect.getMetadata(key, original), wrapped);
    }
    Reflect.defineMetadata(
      JOB_WRITES_METADATA,
      { what, writes } satisfies JobWritesDeclaration,
      wrapped,
    );
    Object.defineProperty(wrapped, 'name', { value: original.name });
    descriptor.value = wrapped;
    return descriptor;
  };
}
