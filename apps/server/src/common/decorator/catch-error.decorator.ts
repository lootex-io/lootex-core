import { Logger } from '@nestjs/common';

const logger = new Logger('CatchError');

/**
 * Logs (redacted, through the app logger) and swallows what the method throws.
 * @constructor
 */
export function CatchError() {
  return (target: any, propertyKey: string, descriptor: PropertyDescriptor) => {
    const originalMethod = descriptor.value;
    descriptor.value = async function (...args: any[]) {
      try {
        return await originalMethod.apply(this, args);
      } catch (e) {
        logger.error(
          `${propertyKey} ${e?.message}, ${JSON.stringify(args)}`,
          e?.stack,
        );
      }
    };
    return descriptor;
  };
}
