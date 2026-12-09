/**
 * Auth Custom Decorators
 * @summary a collection of decorators used for Auth Module
 * @module
 */
import { CookieSerializeOptions } from 'cookie';
import { Account, Wallet } from '@/model/entities';
import { createParamDecorator, ExecutionContext } from '@nestjs/common';
import { RequestWithAuth } from './auth.interface';
import { env } from '@/configuration/env';
import { productionCookieSameSite } from '@/configuration/cookie-site';

/**
 * @decorator CurrentUser
 * @description decorate route handler parameters to get contextual user (UserAccounts)
 *              depends: AuthJwtGuard, returns null if not logged in
 * @return {Account | null} user
 */
export const CurrentUser = createParamDecorator(
  (_, context: ExecutionContext): Account | null => {
    const ctx = context.switchToHttp();
    const request: RequestWithAuth = ctx.getRequest();
    return request.user || null;
  },
);

/**
 * @decorator CurrentWallet
 * @description decorate route handler parameters to get Wallet instance that is used to log in
 *              depends: AuthJwtGuard, returns null if not logged in
 * @return {Wallet | null} wallet
 */
export const CurrentWallet = createParamDecorator(
  (_, context: ExecutionContext): Wallet | null => {
    const ctx = context.switchToHttp();
    const request: RequestWithAuth = ctx.getRequest();
    return request.wallet || null;
  },
);

/**
 * @decorator FlexCookieOption
 * @description cookie options for the auth cookie, driven by environment:
 *              AUTH_LOCAL_COOKIE=true gives a same-site cookie usable over
 *              plain HTTP (local / single-host setups); otherwise the cookie
 *              requires HTTPS and is SameSite=Lax when API_PUBLIC_URL is
 *              same-site with APP_URL, None (cross-site capable) otherwise
 *              (configuration/cookie-site.ts).
 *              AUTH_COOKIE_DOMAIN optionally widens it to a parent domain.
 * @return {CookieSerializeOptions} options
 */
export const authCookieOptions = (): CookieSerializeOptions => {
  const isLocalCookie = env.authLocalCookie();
  const options: CookieSerializeOptions = {
    httpOnly: true,
    path: '/',
    // review 4, default (e): the production cookie is Lax when the API and
    // the frontend are same-site, None (cross-site) otherwise
    sameSite: isLocalCookie
      ? 'lax'
      : productionCookieSameSite(
          env.appUrl(),
          env.apiPublicUrl(),
          env.authCookieSameSite(),
        ),
    // Review 3: AUTH_LOCAL_COOKIE=true is the .env.example default, so a
    // deployment that forgot to turn it off sent the session cookie without
    // Secure; whenever the frontend is served over https it is Secure anyway.
    secure: !isLocalCookie || /^https:/i.test(env.appUrl().trim()),
  };
  const domain = env.authCookieDomain();
  if (domain) {
    options.domain = domain;
  }
  return options;
};

export const FlexCookieOption = createParamDecorator(
  (_): CookieSerializeOptions => authCookieOptions(),
);
