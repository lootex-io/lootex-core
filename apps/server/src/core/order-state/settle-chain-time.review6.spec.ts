import { COUNTER_SETTLE_SECONDS, counterReadIsSettled } from './order-state';

declare const describe: any, it: any, expect: any;

/**
 * Review 6 X17 (product default: 120 s kept, measured in chain time). As
 * found the settle rule compared a block timestamp with `created_at`, the
 * API host's clock: with that clock slow by more than the margin, the head
 * of a node that is behind looked settled and a valid order signed with the
 * maker's new counter was invalidated. Now the margin counts from the
 * timestamp of the block of the creation-time counter read.
 * Model: specs/OrderLifecycle.tla "chainTimeSettle".
 */
describe('X17: the counter settle rule compares block timestamps only', () => {
  const readAt = 1_800_000_000; // block timestamp of the creation-time counter read
  // the API host's clock was 10 minutes slow when it stored the order
  const createdAt = new Date((readAt - 600) * 1000).toISOString();

  it('a block less than the margin after the creation-time read is not settled, whatever created_at says', () => {
    const order = { counterReadBlockTime: readAt, createdAt };
    expect(counterReadIsSettled(order, readAt + 60)).toBe(false);
    expect(counterReadIsSettled(order, readAt + COUNTER_SETTLE_SECONDS - 1)).toBe(false);
  });

  it('a block the margin (chain time) after it is settled', () => {
    expect(counterReadIsSettled({ counterReadBlockTime: readAt, createdAt }, readAt + COUNTER_SETTLE_SECONDS)).toBe(true);
    // stored as text by Postgres (bigint)
    expect(counterReadIsSettled({ counterReadBlockTime: `${readAt}`, createdAt }, readAt + COUNTER_SETTLE_SECONDS)).toBe(true);
  });

  it('a row stored before the column existed keeps the created_at rule (documented limitation)', () => {
    expect(counterReadIsSettled({ counterReadBlockTime: null, createdAt }, readAt + 60)).toBe(true);
    expect(counterReadIsSettled({ counterReadBlockTime: null, createdAt: null }, readAt)).toBe(true);
  });
});
