import { CookieSerializeOptions } from 'cookie';
import {
  Controller,
  Get,
  Post,
  Query,
  Body,
  HttpException,
  HttpCode,
  HttpStatus,
  Res,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ApiCookieAuth, ApiTags } from '@nestjs/swagger';
import { ConfigurationService } from '@/configuration/configuration.service';
import {
  ResponseWithCookie,
  LootexJwtPayload,
  AuthGetAccountInfoResult,
  AuthGetChallengeResult,
  AuthSupportedChainFamily,
} from '@/api/v3/auth/auth.interface';
import { GetChallengeDto, AccountAuthBaseDto } from '@/api/v3/auth/auth.dto';
import { AUTH_COOKIE_EXPIRE_DATE } from '@/common/utils/constants';
import { Account, Wallet } from '@/model/entities';
import { AuthService } from './auth.service';
import { AuthJwtGuard } from './auth.jwt.guard';
import { CurrentUser, CurrentWallet, FlexCookieOption } from './auth.decorator';
import { AccountService } from '../account/account.service';
import { AccountPrivateInterceptor } from '../account/account.interceptor';
import { ReadOnly } from '@/common/decorators/http-safety.decorator';
import { StrictThrottle } from '@/common/guards/throttle';

@ApiTags('Auth')
@ApiCookieAuth()
@Controller('api/v3/auth')
export class AuthController {
  constructor(
    private readonly configurationService: ConfigurationService,
    private readonly accountService: AccountService,
    private readonly jwtService: JwtService,
    private readonly authService: AuthService,
  ) {}

  private assertEvm(chainFamily: AuthSupportedChainFamily) {
    if (chainFamily !== AuthSupportedChainFamily.ETH) {
      throw new HttpException(
        'Chain family not supported',
        HttpStatus.BAD_REQUEST,
      );
    }
  }

  // @dev getChallenge: a one-time EIP-4361 sign-in message for the address,
  //      stored under its own nonce (asking again, by anyone, never replaces it).
  //      POST (second review S5): it stores the challenge in Redis.
  @Post('/challenge/get')
  // 200, as the GET answered: it returns a challenge, it creates no resource
  @HttpCode(HttpStatus.OK)
  @StrictThrottle()
  async getChallenge(
    @Query() getChallengeDto: GetChallengeDto,
  ): Promise<AuthGetChallengeResult> {
    this.assertEvm(getChallengeDto.chainFamily);
    const { challenge, nonce } = await this.authService.getOneTimeChallenge(
      getChallengeDto.address,
    );
    return {
      chainFamily: getChallengeDto.chainFamily,
      address: getChallengeDto.address,
      challenge,
      nonce,
    };
  }

  // @dev signIn: sign in with a wallet signature, creates the account on first use
  @UseInterceptors(AccountPrivateInterceptor)
  @Post('/web3/sign-in')
  @StrictThrottle()
  async signIn(
    @Body() accountSignInDto: AccountAuthBaseDto,
    @FlexCookieOption() cookieOption: CookieSerializeOptions,
    @Res({ passthrough: true }) response: ResponseWithCookie,
  ) {
    this.assertEvm(accountSignInDto.chainFamily);
    const jwtToken = await this.authService.handleSignInEth(accountSignInDto);
    response.cookie(
      this.configurationService.get('AUTH_JWT_COOKIE_KEY'),
      jwtToken,
      cookieOption,
    );

    const jwtValue = this.jwtService.decode(jwtToken) as LootexJwtPayload;
    return await this.accountService.getProfile(jwtValue.username);
  }

  // @dev signOut: clears the auth cookie. The JWT itself stays valid until it
  //      expires (JWT_EXPIRES_IN); there is no revocation list.
  // POST (second review S5): a GET could be fired by any page
  // (`<img src=…/sign-out>`) and would log the visitor out
  @UseGuards(AuthJwtGuard)
  @Post('/web3/sign-out')
  async signOut(
    @FlexCookieOption() cookieOption: CookieSerializeOptions,
    @Res({ passthrough: true }) response: ResponseWithCookie,
  ): Promise<boolean> {
    response.cookie(this.configurationService.get('AUTH_JWT_COOKIE_KEY'), '', {
      ...cookieOption,
      expires: AUTH_COOKIE_EXPIRE_DATE,
    });
    return true;
  }

  // @dev getAccountInfo: the signed-in account and the wallet used to sign in
  @UseGuards(AuthJwtGuard)
  @Get('/accounts/me')
  @ReadOnly()
  async getAccountInfo(
    @CurrentUser() user: Account,
    @CurrentWallet() wallet: Wallet,
  ): Promise<AuthGetAccountInfoResult> {
    return {
      id: user.id,
      username: user.username,
      avatarUrl: user.avatarUrl,
      introduction: user.introduction,
      walletId: wallet.id,
      address: wallet.address,
    };
  }
}
