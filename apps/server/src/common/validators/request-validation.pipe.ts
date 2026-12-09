import { SetMetadata, ValidationPipe } from '@nestjs/common';
import type { ValidatorOptions } from 'class-validator';
import type { ValidationError } from '@nestjs/common';

/**
 * The global validation pipe (main.ts; fourth review U12).
 *
 * A query key or body field that the route's DTO does not declare is a 400
 * (`whitelist` + `forbidNonWhitelisted`), not an extra property on the DTO
 * object: `GET accounts?foo=1` made the filter object non-empty and answered
 * the first account in the table. A DTO whose callers are known to send
 * fields it does not declare can be marked `@AllowUnknownFields('why')`:
 * its unknown fields are then dropped instead of refused (they still never
 * reach the handler). Every such mark is listed in
 * `request-validation.pipe.spec.ts`, so a new one is a reviewed change.
 */
export const ALLOW_UNKNOWN_FIELDS = 'request-validation:allow-unknown-fields';

/** Unknown fields of this DTO are dropped, not refused; `reason` says who sends them. */
export const AllowUnknownFields = (reason: string): ClassDecorator =>
  SetMetadata(ALLOW_UNKNOWN_FIELDS, reason);

export const REQUEST_VALIDATION_OPTIONS = {
  transform: true,
  whitelist: true,
  forbidNonWhitelisted: true,
} as const;

/** the most characters of a request's key a validation message repeats (V2) */
export const ECHOED_KEY_MAX = 40;
/** the longest validation message; the most messages per response (V2) */
export const VALIDATION_MESSAGE_MAX = 300;
export const VALIDATION_MESSAGES_MAX = 20;

const shortKey = (key: string) =>
  key.length > ECHOED_KEY_MAX ? `${key.slice(0, ECHOED_KEY_MAX)}…` : key;

/** a message cut to VALIDATION_MESSAGE_MAX: its head and its tail ("… should not exist") */
const shortMessage = (message: string) =>
  message.length > VALIDATION_MESSAGE_MAX
    ? `${message.slice(0, 100)}…${message.slice(-100)}`
    : message;

/**
 * The request's keys in the messages of `errors`, cut to ECHOED_KEY_MAX
 * characters (review 5, V2: `{"a.a.a.…":1}` made a 1 MB "property … should
 * not exist" message that went to the response and, four times, through the
 * log redactor). Linear: one split / join per message.
 */
const shortenKeys = (errors: ValidationError[], depth = 0): ValidationError[] =>
  errors.slice(0, VALIDATION_MESSAGES_MAX).map((error) => {
    const property = String(error.property ?? '');
    const short = shortKey(property);
    const constraints = error.constraints
      ? Object.fromEntries(
          Object.entries(error.constraints).map(([name, message]) => [
            name,
            short === property ? message : String(message).split(property).join(short),
          ]),
        )
      : undefined;
    return Object.assign(Object.create(Object.getPrototypeOf(error)), error, {
      property: short,
      constraints,
      children: depth < 8 && error.children ? shortenKeys(error.children, depth + 1) : [],
    });
  });

export class RequestValidationPipe extends ValidationPipe {
  constructor() {
    super(REQUEST_VALIDATION_OPTIONS);
  }

  protected validate(
    object: object,
    validatorOptions?: ValidatorOptions,
  ): Promise<ValidationError[]> | ValidationError[] {
    const reason: string | undefined = Reflect.getMetadata(
      ALLOW_UNKNOWN_FIELDS,
      object?.constructor ?? Object,
    );
    return super.validate(
      object,
      reason ? { ...validatorOptions, forbidNonWhitelisted: false } : validatorOptions,
    );
  }

  /** at most VALIDATION_MESSAGES_MAX messages, keys and messages cut (V2) */
  protected flattenValidationErrors(validationErrors: ValidationError[]): string[] {
    return super
      .flattenValidationErrors(shortenKeys(validationErrors))
      .slice(0, VALIDATION_MESSAGES_MAX)
      .map(shortMessage);
  }
}
