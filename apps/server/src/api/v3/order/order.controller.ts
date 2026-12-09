import {
  OrderListResponse,
  OrderHistoryListResponse,
} from './order.interface';
import {
  Controller,
  Post,
  Body,
  UseGuards,
  Get,
  Query,
  UseInterceptors,
  Put,
  HttpException,
  Param,
  Req,
  Ip,
  Logger,
  ParseArrayPipe,
} from '@nestjs/common';
import { MAX_BULK_ORDERS } from '@/core/order-shape/order-shape';
import { REQUEST_VALIDATION_OPTIONS } from '@/common/validators/request-validation.pipe';
import {
  CreateOrderDTO,
  GetAccountOrderReceiveDTO,
  GetOrderDTO,
  GetOrderHistoryDTO,
  SyncOrderDTO,
  SyncTransactionDto,
  DisableOrdersDTO,
} from './order.dto';
import { OrderService } from './order.service';
import { AuthJwtGuard } from '@/api/v3/auth/auth.jwt.guard';
import { OrderList, OrderHistoryList } from './order.interceptor';
import { CurrentUser } from '@/api/v3/auth/auth.decorator';
import { Account } from '@/model/entities';
import { ApiCookieAuth, ApiTags } from '@nestjs/swagger';
import { Cacheable } from '@/common/decorator/cacheable.decorator';
import { ChainId } from '@/common/utils/types';
import { NewAssetList } from '../asset/asset.interceptor';
import { PollerDeadLetterDao } from '@/core/dao/poller-dead-letter-dao';
import { DeadLetterStatus } from '@/common/utils/poller-retry';
import { OperatorTokenGuard } from '@/common/guards/operator-token.guard';
import { ReadOnly, Refreshes } from '@/common/decorators/http-safety.decorator';
import { StrictThrottle, StrictThrottleWhen } from '@/common/guards/throttle';
import { redactUrls } from '@/common/utils/poller-retry';
import { asUnavailable, isInfrastructureError } from '@/common/errors/infrastructure-errors';
import { QueryBoolPipe } from '@/common/validators/query-bool.pipe';

const routeLogger = new Logger('OrderController');

/**
 * T2 (review 3): what a public order route answers when its work failed. An
 * HttpException is the route's own answer and goes out as it is; anything
 * else (an ethers error carries the RPC URL, which may hold an API key; a
 * database error carries SQL) is logged without URLs and answered with a
 * constant text. A caught error's message is never put into an
 * HttpException (order.error-disclosure.spec.ts walks this folder for it).
 */
export const publicFailure = (
  route: string,
  error: unknown,
  message: string,
): HttpException => {
  if (error instanceof HttpException) return error;
  // review 8 A2: a state store / RPC / database outage is not "not accepted"
  // (as found it was a 400): 503 with Retry-After, the client retries
  if (isInfrastructureError(error)) {
    routeLogger.warn(`${route}: unavailable: ${redactUrls(`${(error as Error)?.message ?? error}`)}`);
    return asUnavailable(route, error) as HttpException;
  }
  routeLogger.warn(
    `${route}: ${redactUrls(`${(error as Error)?.message ?? error}`)}`,
  );
  return new HttpException(message, 400);
};

/** `?force=…` as QueryBoolPipe reads it (anything but false / 0 / absent forces) */
export const forcedCollectionOffer = (force: unknown): boolean => {
  const value = Array.isArray(force) ? force[force.length - 1] : force;
  if (value === undefined || value === null || value === '') return false;
  return !['false', '0'].includes(`${value}`.trim().toLowerCase());
};

/**
 * What re-checking `orders` open orders against Seaport may write
 * (OrderStateService.revalidate per order: its version, remaining amounts,
 * a state change with its history label; then the derived best orders of its
 * assets and collection, and their cache keys). For the read-only guard of
 * `@Refreshes` GETs (third review T3).
 */
const ROWS_PER_RECHECK = 20;
const ORDER_RECHECK_WRITES = (orders: number) => ({
  tables: [
    'seaport_order',
    'seaport_order_asset',
    'seaport_order_history',
    'asset_extra',
    'collections',
  ],
  redisKeys: [
    /^order:revalidate:/,
    /^collectionBestListing:/,
    /^collectionBestOffer:/,
    /^collection:best:collection_offer:/,
  ],
  maxRows: orders * ROWS_PER_RECHECK,
});

/**
 * The operator view's text of a dead letter's error: the first sentence of
 * each part, URLs removed, and the error code of an ethers / viem error, never
 * the library's dump (arguments, request bodies, versions, docs links).
 */
export const summarizeDeadLetterError = (text: string | null): string | null => {
  if (text == null) return null;
  const code = /\bcode=([A-Z_]{3,})\b/.exec(text)?.[1];
  const summary = text
    .replace(/\b[a-z]+:\/\/\S+/gi, '<url>')
    .split(/\s[([]|\n|Request Arguments:|Docs:|Version:/)[0]
    .replace(/missing revert data in call exception/gi, 'call reverted without data')
    .trim()
    .slice(0, 300);
  return code ? `${summary} [${code}]` : summary;
};

@ApiTags('Order')
@ApiCookieAuth()
@Controller('api/v3')
export class OrderController {
  constructor(
    private readonly orderService: OrderService,
    private readonly pollerDeadLetterDao: PollerDeadLetterDao,
  ) { }
  @Post('orders')
  @StrictThrottle()
  async createSeaportOrder(@Body() createOrderDto: CreateOrderDTO, @Req() req) {
    try {
      const apiKey = req.headers['x-api-key'];

      this.orderService.assertOrderTarget(createOrderDto);
      // cheap and offline: refuse a shape the marketplace never creates
      // before any chain call (createOrder checks it again)
      await this.orderService.assertOrderShape(createOrderDto);

      const seaportOrder =
        this.orderService.getSeaportOrderStructureByCreateOrderDTO(
          createOrderDto,
        );

      const isSignatureValid =
        await this.orderService.isValidateSeaportOrdersSignature(
          +createOrderDto.chainId,
          createOrderDto.exchangeAddress.toLowerCase(),
          [seaportOrder],
        );

      if (!isSignatureValid) {
        throw new HttpException('Invalid signature', 400);
      }

      return await this.orderService.createOrder(createOrderDto, {
        apiKey,
      });
    } catch (error) {
      throw publicFailure('POST orders', error, 'Order not accepted');
    }
  }

  @Post('orders/bulk')
  @StrictThrottle()
  async createBulkSeaportOrder(
    // every element is validated like the body of POST orders (R6), and the
    // array is capped (R15)
    // V14 (review 5): the global pipe skips arrays; the list pipe refuses
    // undeclared fields of an item itself, like the body of POST orders
    @Body(new ParseArrayPipe({ items: CreateOrderDTO, ...REQUEST_VALIDATION_OPTIONS }))
    createOrderDtos: CreateOrderDTO[],
    @Req() req,
  ) {
    try {
      const apiKey = req.headers['x-api-key'];

      if (!Array.isArray(createOrderDtos) || createOrderDtos.length === 0) {
        throw new HttpException('No orders', 400);
      }
      if (createOrderDtos.length > MAX_BULK_ORDERS) {
        throw new HttpException(
          `At most ${MAX_BULK_ORDERS} orders per request`,
          400,
        );
      }
      // The signatures below are checked against the first order's contract,
      // so every order has to be for a configured one, and the same one.
      createOrderDtos.forEach((order) =>
        this.orderService.assertOrderTarget(order),
      );
      if (
        new Set(createOrderDtos.map((o) => `${o.exchangeAddress}`.toLowerCase()))
          .size !== 1
      ) {
        throw new HttpException('All orders must be for one Seaport', 400);
      }
      // all or nothing: no order is stored if one has a shape we refuse
      for (const order of createOrderDtos) {
        await this.orderService.assertOrderShape(order);
      }

      const seaportOrders = createOrderDtos.map((order) =>
        this.orderService.getSeaportOrderStructureByCreateOrderDTO(order),
      );

      const isSignatureValid =
        await this.orderService.isValidateSeaportOrdersSignature(
          +createOrderDtos[0].chainId,
          createOrderDtos[0].exchangeAddress.toLowerCase(),
          seaportOrders,
        );

      if (!isSignatureValid) {
        throw new HttpException('Invalid signature', 400);
      }

      // S15: all or nothing — every order is checked before any is stored,
      // and they are stored in one transaction; answered in request order
      return await this.orderService.createOrders(createOrderDtos, { apiKey });
    } catch (error) {
      throw publicFailure('POST orders/bulk', error, 'Orders not accepted');
    }
  }

  @Get('orders')
  @Refreshes(
    're-checks the shown offers of one token against Seaport (throttled); collection rows / owners of the listed assets',
    ORDER_RECHECK_WRITES(10),
  )
  @UseInterceptors(OrderList)
  async getSeaportOrder(
    @Query() getOrderDto: GetOrderDTO,
  ): Promise<OrderListResponse> {
    const { orders, count } = await this.orderService.getOrder(getOrderDto);
    return { orders, count };
  }

  @Get('orders/history')
  @Refreshes('caches its answer', { tables: [], maxRows: 0 })
  @UseInterceptors(OrderHistoryList)
  async getSeaportOrderHistory(
    @Query() getOrderHistoryDto: GetOrderHistoryDTO,
  ): Promise<OrderHistoryListResponse> {
    const { ordersHistory, count } =
      await this.orderService.getOrderHistory(getOrderHistoryDto);
    return { ordersHistory, count };
  }

  @Get('orders/account/received-offer')
  @ReadOnly()
  @UseInterceptors(NewAssetList)
  async getAccountReceived(
    @Query() GetAccountOrderReceiveDTO: GetAccountOrderReceiveDTO,
  ) {
    return this.orderService.getAccountOrderReceived(GetAccountOrderReceiveDTO);
  }

  @Get('orders/sync')
  @StrictThrottle()
  @Refreshes('closes one order Seaport reports filled / cancelled', ORDER_RECHECK_WRITES(1))
  async syncSeaportOrder(@Query() params: SyncOrderDTO): Promise<string[]> {
    try {
      // params.exchangeAddress is accepted for compatibility and ignored:
      // the order's own Seaport contract is the one that is asked
      return await this.orderService.syncOrderByHash(
        params.hash,
        params.chainId,
      );
    } catch (error) {
      throw publicFailure('GET orders/sync', error, 'Order not synced');
    }
  }

  @Get('orders/event-poller/status')
  @ReadOnly()
  @Cacheable({
    seconds: 10,
  })
  async getEventPollerStatus() {
    return await this.orderService.getEventPollerStatus();
  }

  /**
   * Operator view of poller_dead_letter: events a poller could not apply,
   * still being retried (`retrying`) or given up on (`parked`). Default: both.
   * Read-only; URLs are removed from the errors (they may carry RPC keys).
   * Re-queue a parked event with the SQL in README.md, "Operator notes".
   * Operators only (second review S19): 404 unless OPERATOR_TOKEN is set,
   * then the token in X-Operator-Token.
   */
  @UseGuards(OperatorTokenGuard)
  @Get('orders/event-poller/dead-letters')
  @ReadOnly()
  async getPollerDeadLetters(
    @Query('status') status?: DeadLetterStatus,
    @Query('limit') limit?: string,
  ) {
    if (status && !['retrying', 'parked', 'resolved'].includes(status)) {
      throw new HttpException('status must be retrying, parked or resolved', 400);
    }
    const rows = await this.pollerDeadLetterDao.list({
      status,
      limit: limit ? Number(limit) : undefined,
    });
    // review 4 (B1): an answer carries no library error dump, not even to an
    // operator; the view shows a summary, the full (redacted) text stays in
    // poller_dead_letter.last_error for psql (README, "Operator notes")
    return rows.map(({ payload: _payload, ...row }) => ({
      ...row,
      lastError: summarizeDeadLetterError(row.lastError),
    }));
  }

  @Put('orders/sync/:chainId/:txHash')
  @StrictThrottle()
  async syncSeaportOrderByTxHash(
    @Ip() ip,
    @Param('chainId')
    chainId: ChainId,
    @Param('txHash') txHash: string,
    @Body() dto: SyncTransactionDto,
  ) {
    try {
      // the ip only goes to the operator log, never into history rows (R17)
      dto.ip = ip;
      dto.ipCountry = null;
      // string[] of what was applied, 404 for an unknown hash (R8), or
      // { status: 'unconfirmed', confirmations, required } while the
      // transaction has fewer than EVENT_POLLER_CONFIRMATIONS blocks on top (G15)
      return await this.orderService.syncSeaportOrderByTxHash(
        chainId,
        txHash,
        dto,
      );
    } catch (error) {
      throw publicFailure(
        'PUT orders/sync/:chainId/:txHash',
        error,
        'Transaction not synced',
      );
    }
  }

  // check orders/offerer/assets for certification
  // Public: at most CERTIFICATION_MAX_ORDERS orders, each validated (a bare
  // array is not validated by the global ValidationPipe)
  @Post('orders/certification')
  @StrictThrottle()
  async getOrdersCertification(
    @Body(new ParseArrayPipe({ items: SyncOrderDTO, ...REQUEST_VALIDATION_OPTIONS }))
    syncOrdersDTO: SyncOrderDTO[],
  ) {
    return await this.orderService.getOrdersCertification(syncOrdersDTO);
  }

  @Get('orders/collection-offer')
  @Refreshes('collections.best_collection_offer_order_id and its cache', {
    ...ORDER_RECHECK_WRITES(3),
    maxRows: 3 * ROWS_PER_RECHECK + 1,
    redisKeys: [
      ...ORDER_RECHECK_WRITES(3).redisKeys,
      /^collection:best:collection_offer:.*:force$/,
    ],
  })
  // review 8 Z12(a): a forced rebuild (a state-store key, chain re-checks)
  // has the strict limit; the plain read has the global one
  @StrictThrottleWhen((request) => forcedCollectionOffer(request?.query?.force))
  async getCollectionOffer(
    @Query('slug') slug: string,
    // U20: '?force=false' is the string 'false' (truthy) without the pipe
    @Query('force', QueryBoolPipe) force?: boolean,
  ) {
    // a repeated `?slug=` arrives as an array
    if (typeof slug !== 'string' || !slug || slug.length > 200) {
      throw new HttpException('slug is required', 400);
    }
    return {
      bestCollectionOfferOrder: await this.orderService.getBestCollectionOffer(
        slug,
        force,
      ),
    };
  }

  @Put('orders/disable')
  @UseGuards(AuthJwtGuard)
  async disableOrder(
    @Query() options: DisableOrdersDTO,
    @CurrentUser() user: Account,
  ) {
    return await this.orderService.disableOrder(user.id, options);
  }

  @Put('orders/best-listing')
  @StrictThrottle()
  async cacheBestListing(
    @Query('chainId') chainId?: ChainId,
    @Query('contractAddress') contractAddress?: string,
  ) {
    return await this.orderService.updateCollectionBestListingToCache(
      contractAddress,
      chainId,
      {
        force: true,
      },
    );
  }

  // Not cached: it is static configuration, and a cached copy would outlive a
  // restart with a changed fee.
  @Get('orders/platform-fee')
  @ReadOnly()
  getPlatformFee() {
    return this.orderService.getPlatformFee();
  }
}
