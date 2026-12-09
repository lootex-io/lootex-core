/**
 * AuthJwtGuard / AuthJwtGuardOptional
 * - validate the session JWT (cookie) and attach @CurrentUser / @CurrentWallet
 *
 * Both share resolveJwtSession(). A session is the account (sub) and the
 * wallet it signed in with (wallet_id); it is valid only while
 *   - the token verifies with JWT_SECRET under an HMAC algorithm and carries
 *     a numeric `exp` in the future (a token without `exp` is refused: it
 *     would never expire),
 *   - `sub` and `wallet_id` are UUIDs,
 *   - the account exists, is ACTIVE, not blocked, not deleted (deleted_at),
 *     and its username is still the one in the token,
 *   - exactly one of the account's wallets has the token's wallet_id, and
 *     that wallet is ACTIVE, not deleted and not quarantined by a migration
 *     (`legacy_quarantined`, review 9 S2: it is another account's address).
 */
import { AUTH_COOKIE_EXPIRE_DATE } from '@/common/utils';
import { Account, Wallet } from '@/model/entities';
import {
  CanActivate,
  ExecutionContext,
  HttpException,
  HttpStatus,
  Injectable,
} from '@nestjs/common';
import { HttpArgumentsHost } from '@nestjs/common/interfaces';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { authCookieOptions } from './auth.decorator';
import {
  LootexJwtPayload,
  RequestWithAuth,
  ResponseWithCookie,
} from './auth.interface';
import { InjectModel } from '@nestjs/sequelize';
import { BlockStatus } from '@/model/entities/constant-model';
import { ALLOWED_JWT_ALGORITHMS } from '@/configuration/auth-secrets';

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type JwtSessionResult =
  | { kind: 'none' }
  | { kind: 'ok'; user: Account; wallet: Wallet }
  /** the token itself is bad: missing claims, bad signature, expired */
  | { kind: 'badToken'; message: string }
  /** the token is genuine but the account / wallet no longer qualifies */
  | { kind: 'denied'; message: string; status: HttpStatus };

/** The JWT algorithms to accept: the configured one, if it is an HMAC one. */
export const acceptedJwtAlgorithms = (configured: string | undefined) =>
  ALLOWED_JWT_ALGORITHMS.filter((alg) => alg === configured);

/**
 * Pure part of the session check: from a verified payload and the account
 * row (with its wallets) to the verdict.
 */
export const judgeJwtSession = (
  payload: LootexJwtPayload,
  account: Account | null,
  nowMs: number,
): JwtSessionResult => {
  if (typeof payload?.exp !== 'number' || nowMs >= payload.exp * 1000) {
    return { kind: 'badToken', message: 'AuthJwt: access token expired' };
  }
  if (
    typeof payload.sub !== 'string' ||
    !UUID_REGEX.test(payload.sub) ||
    typeof payload.wallet_id !== 'string' ||
    !UUID_REGEX.test(payload.wallet_id)
  ) {
    return { kind: 'badToken', message: 'AuthJwt: malformed access token' };
  }
  const denied = (
    message: string,
    status: HttpStatus = HttpStatus.UNAUTHORIZED,
  ): JwtSessionResult => ({ kind: 'denied', message, status });

  if (!account || account.deletedAt) {
    return denied('AuthJwt: account not found');
  }
  if (account.status !== 'ACTIVE') {
    return denied('AuthJwt: account suspended');
  }
  if (account.block === BlockStatus.BLOCKED) {
    return denied('AuthJwt: account blocked', HttpStatus.FORBIDDEN);
  }
  if (payload.username !== account.username) {
    return denied('AuthJwt: access invalidated by account update');
  }
  const wallets = (account.wallets ?? []).filter(
    (wallet: Wallet) =>
      wallet.id === payload.wallet_id && wallet.accountId === account.id,
  );
  if (wallets.length !== 1) {
    return denied('AuthJwt: wallet fatal error');
  }
  const [wallet] = wallets;
  if (wallet.status !== 'ACTIVE' || wallet.deletedAt) {
    return denied('AuthJwt: wallet suspended');
  }
  // review 9 S2: a row a migration quarantined is another account's address
  // (the reader leaves it out; this is the pure check's own word on it)
  if (wallet.legacyQuarantined) {
    return denied('AuthJwt: wallet quarantined');
  }
  return { kind: 'ok', user: account, wallet };
};

@Injectable()
class JwtSessionResolver {
  constructor(
    @InjectModel(Account)
    protected readonly accountsRepository: typeof Account,

    protected readonly jwtService: JwtService,

    protected readonly configService: ConfigService,
  ) {}

  protected clearJwtCookie(ctx: HttpArgumentsHost): void {
    ctx
      .getResponse<ResponseWithCookie>()
      .cookie(this.configService.get('AUTH_JWT_COOKIE_KEY'), '', {
        ...authCookieOptions(),
        expires: AUTH_COOKIE_EXPIRE_DATE,
      });
  }

  protected async resolveJwtSession(
    request: RequestWithAuth,
  ): Promise<JwtSessionResult> {
    const token: string | undefined =
      request.cookies?.[this.configService.get('AUTH_JWT_COOKIE_KEY')];
    if (!token) {
      return { kind: 'none' };
    }
    let payload: LootexJwtPayload;
    try {
      payload = this.jwtService.verify(token, {
        secret: this.configService.get('JWT_SECRET'),
        algorithms: acceptedJwtAlgorithms(
          this.configService.get('JWT_ALGORITHM'),
        ),
      }) as LootexJwtPayload;
    } catch {
      return { kind: 'badToken', message: 'AuthJwt: invalid access token' };
    }
    // claims are checked before the database is asked
    const pre = judgeJwtSession(payload, null, Date.now());
    if (pre.kind === 'badToken') {
      return pre;
    }
    // Wallet's default scope leaves out a quarantined row (review 9 S2);
    // an outer join: an account without a wallet left is "wallet fatal error"
    const account = await this.accountsRepository.findByPk(payload.sub, {
      include: [{ model: Wallet, required: false }],
    });
    return judgeJwtSession(payload, account, Date.now());
  }
}

@Injectable()
export class AuthJwtGuard extends JwtSessionResolver implements CanActivate {
  async canActivate(context: ExecutionContext): Promise<boolean> {
    const ctx: HttpArgumentsHost = context.switchToHttp();
    const request: RequestWithAuth = ctx.getRequest();
    const session = await this.resolveJwtSession(request);
    switch (session.kind) {
      case 'ok':
        request.user = session.user;
        request.wallet = session.wallet;
        return true;
      case 'none':
        throw new HttpException(
          'AuthJwt: no access token supplied',
          HttpStatus.UNAUTHORIZED,
        );
      case 'badToken':
        this.clearJwtCookie(ctx);
        throw new HttpException(session.message, HttpStatus.UNAUTHORIZED);
      case 'denied':
        this.clearJwtCookie(ctx);
        throw new HttpException(session.message, session.status);
    }
  }
}

/**
 * Lets anonymous requests through; a missing, invalid or expired token counts
 * as anonymous. A genuine token whose account or wallet no longer qualifies
 * is refused (as AuthJwtGuard does).
 */
@Injectable()
export class AuthJwtGuardOptional
  extends JwtSessionResolver
  implements CanActivate
{
  async canActivate(context: ExecutionContext): Promise<boolean> {
    const ctx: HttpArgumentsHost = context.switchToHttp();
    const request: RequestWithAuth = ctx.getRequest();
    const session = await this.resolveJwtSession(request);
    switch (session.kind) {
      case 'ok':
        request.user = session.user;
        request.wallet = session.wallet;
        return true;
      case 'none':
      case 'badToken':
        return true;
      case 'denied':
        this.clearJwtCookie(ctx);
        throw new HttpException(session.message, session.status);
    }
  }
}
