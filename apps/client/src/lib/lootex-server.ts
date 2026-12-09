/**
 * The API client for server components (pages, generateMetadata): the same
 * client as lib/lootex, plus the visitor-IP headers of lib/ssr-forward,
 * built per request from that request's headers. Server-only: it reads the
 * server-only env SSR_FORWARD_SECRET and next/headers; architecture.test.ts
 * (rule g) allows importing it only from server files under app/ and reading
 * the secret only here.
 */
import { readFileSync } from 'node:fs';
import { createApiClient } from '@/sdk/exports/api';
import { headers } from 'next/headers';
import { lootex } from './lootex';
import { ssrForwardHeaders } from './ssr-forward';

/**
 * SSR_FORWARD_SECRET, or the trimmed content of the file named by
 * SSR_FORWARD_SECRET_FILE (the development compose stack mounts a generated
 * secret file, like the API's *_FILE secrets). Unset or unreadable: no
 * forwarding headers are sent.
 */
let fileSecret: string | undefined;
const forwardSecret = (): string | undefined => {
  const direct = process.env.SSR_FORWARD_SECRET;
  if (direct) return direct;
  const file = process.env.SSR_FORWARD_SECRET_FILE;
  if (!file) return undefined;
  if (fileSecret === undefined) {
    try {
      fileSecret = readFileSync(file, 'utf8').trim();
    } catch {
      fileSecret = '';
    }
  }
  return fileSecret || undefined;
};

export const serverApiClient = () =>
  createApiClient({
    client: lootex,
    customHeaders: ssrForwardHeaders({
      isServer: typeof window === 'undefined',
      secret: forwardSecret(),
      incoming: headers(),
    }),
  });
