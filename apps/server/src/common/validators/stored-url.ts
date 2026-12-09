import { applyDecorators } from '@nestjs/common';
import {
  ValidateBy,
  ValidateIf,
  ValidationOptions,
  buildMessage,
} from 'class-validator';

/**
 * URLs a user stores for others to open or render (second review S14): an
 * account avatar, a collection's images, video and external links. Only
 * `https:` (and, for media that the client resolves through its IPFS gateway,
 * `ipfs:`); never `javascript:`, `data:`, `vbscript:`, `file:` or plain
 * `http:`, whatever the case or the whitespace / control characters a browser
 * would strip before reading the scheme. Confirmed by the product owner
 * 2026-12-08: https only (ipfs for image / video media); no http, no mailto.
 */
export const STORED_URL_MAX_LENGTH = 2048;

export type StoredUrlKind = 'link' | 'media';

const SCHEMES: Record<StoredUrlKind, readonly string[]> = {
  link: ['https:'],
  media: ['https:', 'ipfs:'],
};

/** True when `value` is a storable URL of this kind (see module comment). */
export const isStoredUrl = (value: unknown, kind: StoredUrlKind): boolean => {
  if (typeof value !== 'string') return false;
  if (value.length === 0 || value.length > STORED_URL_MAX_LENGTH) return false;
  // what a browser ignores in front of / inside a scheme must not be there
  // at all: leading spaces, tabs, newlines, other control characters
  // eslint-disable-next-line no-control-regex
  if (/[\u0000- \u007f]/.test(value)) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (!SCHEMES[kind].includes(url.protocol)) return false;
  if (url.protocol === 'https:' && (!url.hostname || url.username || url.password)) {
    return false;
  }
  return true;
};

/**
 * An optional stored URL field: absent, null or '' (= none) pass; anything
 * else must be a {@link isStoredUrl} of this kind.
 */
export const StoredUrlField = (kind: StoredUrlKind): PropertyDecorator =>
  applyDecorators(
    ValidateIf((_, value) => value !== undefined && value !== null && value !== ''),
    IsStoredUrl(kind),
  );

/** class-validator decorator for {@link isStoredUrl}. */
export const IsStoredUrl = (
  kind: StoredUrlKind,
  options?: ValidationOptions,
): PropertyDecorator =>
  ValidateBy(
    {
      name: 'isStoredUrl',
      constraints: [kind],
      validator: {
        validate: (value) => isStoredUrl(value, kind),
        defaultMessage: buildMessage(
          (each) =>
            `${each}$property must be an ${SCHEMES[kind].join(' or ')} URL`,
          options,
        ),
      },
    },
    options,
  );
