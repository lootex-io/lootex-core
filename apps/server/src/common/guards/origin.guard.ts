/**
 * Cross-site request forgery guard (review R3 / G2), applied to every request
 * by main.ts before any route runs.
 *
 * A request is checked when it is
 *   - state-changing (any method but GET / HEAD / OPTIONS), or
 *   - carries the session cookie (any method: a foreign page must not read
 *     the signed-in user's data either).
 * A checked request is rejected with 403 when it names an origin that is not
 * in the allow-list (CORS_ORIGINS, default the origin of APP_URL): the Origin
 * header, or, when the browser sent none, the origin of the Referer header.
 * `Origin: null` (sandboxed frames, data: URLs, some redirects) is an origin
 * that is not allowed.
 *
 * A request with neither header passes, except a state-changing request that
 * carries the session cookie (second review S5): that one also needs
 * `Sec-Fetch-Site: same-origin` (third review T18; `same-site` only with
 * ORIGIN_GUARD_ALLOW_SAME_SITE=true), else it is refused. Browsers
 * send Origin on every non-GET/HEAD request (Fetch standard), so the app is
 * not affected; a cookie-less client (curl, the e2e harness, Next.js
 * server-side rendering of GETs) is not affected either, because without the
 * cookie a forged request carries no authority. No GET route writes on the
 * session's behalf any more (public-endpoints.spec.ts checks it), so a
 * cookie-carrying GET without Origin (server-side rendering) still passes.
 */
import { HttpStatus } from '@nestjs/common';
import { toOrigin } from '@/configuration/app-origin';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export type OriginCheckRequest = {
  method: string;
  headers: Record<string, string | string[] | undefined>;
  cookies?: Record<string, string | undefined>;
};

const header = (
  request: OriginCheckRequest,
  name: string,
): string | undefined => {
  const value = request.headers[name];
  return Array.isArray(value) ? value[0] : value;
};

/**
 * The verdict for one request: null = allowed, otherwise the reason it is
 * rejected.
 */
export const originCheckFailure = (
  request: OriginCheckRequest,
  allowed: ReadonlySet<string>,
  sessionCookieName: string,
  options: OriginCheckOptions = {},
): string | null => {
  const method = request.method.toUpperCase();
  // CORS preflights carry no credentials and change nothing; the CORS
  // middleware answers them (without permission for a foreign origin)
  if (method === 'OPTIONS') return null;
  const hasSession = Boolean(request.cookies?.[sessionCookieName]);
  const stateChanging = !SAFE_METHODS.has(method);
  if (!hasSession && !stateChanging) return null;

  const origin = header(request, 'origin');
  if (origin !== undefined) {
    const normalised = toOrigin(origin);
    return normalised && allowed.has(normalised)
      ? null
      : `Origin ${origin} is not allowed`;
  }
  const referer = header(request, 'referer');
  if (referer !== undefined) {
    const normalised = toOrigin(referer);
    return normalised && allowed.has(normalised)
      ? null
      : `Referer origin ${normalised ?? 'invalid'} is not allowed`;
  }
  // S5: a write that carries the session cookie must prove where it comes
  // from. Without Origin and Referer only the browser's Sec-Fetch-Site can;
  // a request with none of the three (a stripped-referrer form post from an
  // old browser, a misconfigured proxy) is refused rather than trusted.
  // T18: only `same-origin`; `same-site` is any sibling subdomain (a
  // compromised or user-content subdomain), admitted only when the operator
  // says so (ORIGIN_GUARD_ALLOW_SAME_SITE=true).
  if (hasSession && stateChanging) {
    const site = header(request, 'sec-fetch-site');
    const accepted =
      site === 'same-origin' ||
      (site === 'same-site' && options.allowSameSite === true);
    return accepted
      ? null
      : `a request with the session cookie needs an Origin header (Sec-Fetch-Site: ${site ?? 'absent'})`;
  }
  return null;
};

export type OriginCheckOptions = {
  /** accept `Sec-Fetch-Site: same-site` too (ORIGIN_GUARD_ALLOW_SAME_SITE); default false */
  allowSameSite?: boolean;
};

type ExpressLikeResponse = {
  status: (code: number) => { json: (body: unknown) => void };
};

/** The reason of a refusal without the values the request carried. */
export const originFailureCategory = (failure: string): string =>
  /^Referer/i.test(failure)
    ? 'the Referer origin is not allowed'
    : /^Origin/i.test(failure)
      ? 'the Origin is not allowed'
      : 'no allowed Origin or Referer';

/** Express middleware form of {@link originCheckFailure}. */
export const originGuardMiddleware =
  (
    allowed: ReadonlySet<string>,
    sessionCookieName: string,
    options: OriginCheckOptions = {},
  ) =>
  (
    request: OriginCheckRequest,
    response: ExpressLikeResponse,
    next: () => void,
  ): void => {
    const failure = originCheckFailure(
      request,
      allowed,
      sessionCookieName,
      options,
    );
    if (failure) {
      // review 4 (B1): the answer does not echo request data (the origin /
      // referer the caller sent); the reason is a fixed category
      response.status(HttpStatus.FORBIDDEN).json({
        statusCode: HttpStatus.FORBIDDEN,
        message: `Cross-site request rejected: ${originFailureCategory(failure)}`,
      });
      return;
    }
    next();
  };

/** CORS origin callback: reflect only allowed origins (with credentials). */
export const corsOriginCallback =
  (allowed: ReadonlySet<string>) =>
  (
    origin: string | undefined,
    callback: (error: Error | null, allow?: boolean) => void,
  ): void => {
    const normalised = toOrigin(origin);
    callback(null, Boolean(normalised && allowed.has(normalised)));
  };
