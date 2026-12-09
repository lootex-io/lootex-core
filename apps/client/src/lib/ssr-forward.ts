/**
 * SSR forwards the visitor's IP for rate limiting (product owner 2026-12-08).
 * Contract with the API (W6 implements that side): the Next.js SERVER — never
 * the browser — adds to its server-side API requests
 *   X-Visitor-IP: <ip>
 *   X-SSR-Auth:   <secret>
 * where the secret is the server-only env `SSR_FORWARD_SECRET` (never
 * NEXT_PUBLIC_*; unset or empty = neither header is sent).
 *
 * Which address is "the visitor": the frontend's own trusted hop. Next.js
 * (`next start` / standalone) does not expose the socket peer to server
 * components, only the request headers; the reverse proxy directly in front
 * of the frontend APPENDS the peer it saw to `X-Forwarded-For`. So the
 * visitor is the RIGHTMOST entry of `X-Forwarded-For` — everything to its
 * left was sent by the visitor and can be forged — falling back to
 * `X-Real-IP` (set, not appended, by that proxy). Deployments must run the
 * frontend behind exactly one such proxy (docker-compose.prod.yml); a
 * frontend reachable directly would let a visitor choose the rightmost entry.
 * An entry that is not a plain IPv4 / IPv6 address is not forwarded.
 *
 * Pure: the caller passes whether it runs on the server, the secret and the
 * incoming request headers.
 */

export const VISITOR_IP_HEADER = 'X-Visitor-IP';
export const SSR_AUTH_HEADER = 'X-SSR-Auth';

const IPV4 =
  /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
const IPV6 = /^[0-9a-fA-F:]{2,39}(%[0-9A-Za-z]{1,15})?$/;

/** A plain IP address (an IPv4-mapped IPv6 like ::ffff:1.2.3.4 too), or undefined. */
export const plainIp = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  if (IPV4.test(text)) return text;
  const mapped = /^::ffff:(.+)$/i.exec(text);
  if (mapped && IPV4.test(mapped[1])) return text.toLowerCase();
  if (IPV6.test(text) && text.includes(':')) return text.toLowerCase();
  return undefined;
};

type HeaderReader = { get(name: string): string | null };

/** The visitor's IP as the frontend's own proxy reported it (see above). */
export const visitorIp = (incoming: HeaderReader): string | undefined => {
  const forwarded = incoming.get('x-forwarded-for');
  if (forwarded) {
    const hops = forwarded.split(',').map((hop) => hop.trim());
    return plainIp(hops[hops.length - 1]);
  }
  return plainIp(incoming.get('x-real-ip'));
};

/** The headers a server-side API request carries; `{}` in the browser or without a secret. */
export const ssrForwardHeaders = ({
  isServer,
  secret,
  incoming,
}: {
  isServer: boolean;
  secret: string | undefined;
  incoming: HeaderReader | undefined;
}): Record<string, string> => {
  if (!isServer || !secret || !incoming) return {};
  const ip = visitorIp(incoming);
  if (!ip) return {};
  return { [VISITOR_IP_HEADER]: ip, [SSR_AUTH_HEADER]: secret };
};
