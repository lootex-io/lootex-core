/**
 * Second review S19: the poller dead-letter view was public. It is now behind
 * OperatorTokenGuard: 404 without OPERATOR_TOKEN, 401 without the right token.
 */
import 'reflect-metadata';
import { NotFoundException, UnauthorizedException } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { OrderController } from '@/api/v3/order/order.controller';
import { OPERATOR_TOKEN_MIN_LENGTH } from '@/configuration/env';
import { OperatorTokenGuard, isOperatorToken } from './operator-token.guard';

const TOKEN = 't'.repeat(OPERATOR_TOKEN_MIN_LENGTH);
const contextWith = (headers: Record<string, string>) =>
  ({ switchToHttp: () => ({ getRequest: () => ({ headers }) }) }) as any;

describe('operator token (S19)', () => {
  const saved = process.env.OPERATOR_TOKEN;
  afterEach(() => {
    if (saved === undefined) delete process.env.OPERATOR_TOKEN;
    else process.env.OPERATOR_TOKEN = saved;
  });

  it('the dead-letter route is behind OperatorTokenGuard', () => {
    const guards =
      Reflect.getMetadata(GUARDS_METADATA, OrderController.prototype.getPollerDeadLetters) ?? [];
    expect(guards).toContain(OperatorTokenGuard);
  });

  it('without OPERATOR_TOKEN (or a short one) the route does not exist', () => {
    const guard = new OperatorTokenGuard();
    for (const value of [undefined, '', 'short']) {
      if (value === undefined) delete process.env.OPERATOR_TOKEN;
      else process.env.OPERATOR_TOKEN = value;
      expect(() => guard.canActivate(contextWith({ 'x-operator-token': value ?? '' }))).toThrow(
        NotFoundException,
      );
    }
  });

  it('with OPERATOR_TOKEN only the exact token passes', () => {
    process.env.OPERATOR_TOKEN = TOKEN;
    const guard = new OperatorTokenGuard();
    for (const headers of [{}, { 'x-operator-token': '' }, { 'x-operator-token': `${TOKEN}x` }, { 'x-operator-token': TOKEN.slice(1) }]) {
      expect(() => guard.canActivate(contextWith(headers))).toThrow(UnauthorizedException);
    }
    expect(guard.canActivate(contextWith({ 'x-operator-token': TOKEN }))).toBe(true);
    expect(isOperatorToken(TOKEN, undefined)).toBe(false);
  });
});
