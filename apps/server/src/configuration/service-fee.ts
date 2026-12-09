import { Logger } from '@nestjs/common';
import {
  FeeRecipientDenyList,
  deniedFeeRecipient,
  isUsableFeeRecipient,
} from '@/core/order-shape/order-shape';
import { FEE_PERCENT_MAX_BPS, parseFeePercent } from '@/core/order-shape/fee-percent';
import { parseAddressList } from '@/configuration/address-list';

/**
 * Review 4, U2 (W8): the boot check of the configured operator fee recipient
 * (SERVICE_FEE_ADDRESS; the only fee recipient configured by environment —
 * creator fee recipients live in the collections table and are checked by
 * the API and the order-shape check).
 *
 *   - SERVICE_FEE_ADDRESS set to something that is not a usable fee
 *     recipient (isUsableFeeRecipient: a 0x address of 40 hex digits, not the
 *     zero address) — with or without a rate: a typo, refused.
 *   - SERVICE_FEE_RATE above 0 (and below 100, the "no fee" sentinel of
 *     common/utils/constants.ts) with no SERVICE_FEE_ADDRESS: the fee would
 *     be silently off, refused.
 *   - empty address and rate 0 / unset: no operator fee, fine.
 *
 * NODE_ENV=production: the process refuses to start. Other modes: one
 * warning (the fee stays off, as before). A rate the fee-percent parser
 * refuses already stops every mode (common/utils/constants.ts, W5-H2); it is
 * not reported twice here.
 */
export type ServiceFeeInput = {
  address: string | undefined;
  rate: string | undefined;
};

const rateBps = (rate: string | undefined): bigint | null => {
  const text = (rate ?? '').trim();
  if (text === '') return BigInt(0);
  try {
    return parseFeePercent(text);
  } catch {
    return null; // reported by constants.ts at load
  }
};

/**
 * `deny`: contracts that are never a fee recipient (`deniedFeeRecipient` of
 * core/order-shape: the configured Seaport contracts; every currency
 * contract of the chain, decision 49 — orchestrator default, NOT yet
 * confirmed by the product owner). A plain list is taken as Seaport
 * contracts. A fee paid to the exchange or a currency contract is lost.
 */
export const serviceFeeRecipientProblems = (
  input: ServiceFeeInput,
  deny: readonly string[] | FeeRecipientDenyList = [],
): string[] => {
  const address = (input.address ?? '').trim();
  const bps = rateBps(input.rate);
  const charges = bps !== null && bps > BigInt(0) && bps < FEE_PERCENT_MAX_BPS;
  if (address !== '' && !isUsableFeeRecipient(address)) {
    return [
      `SERVICE_FEE_ADDRESS is not a usable fee recipient ("${address}": it must be a 0x address of 40 hex digits and not the zero address; leave it empty for no operator fee)`,
    ];
  }
  const denied =
    address === ''
      ? null
      : deniedFeeRecipient(address, isDenyList(deny) ? deny : { exchanges: deny });
  if (denied !== null) {
    return [
      `SERVICE_FEE_ADDRESS is a marketplace contract ("${address}" is ${denied}; a fee paid to the exchange or to a currency contract is lost)`,
    ];
  }
  if (address === '' && charges) {
    return [
      `SERVICE_FEE_RATE is ${(input.rate ?? '').trim()} but SERVICE_FEE_ADDRESS is empty: the operator fee would be silently off (set the address, or SERVICE_FEE_RATE=0)`,
    ];
  }
  return [];
};

const isDenyList = (
  deny: readonly string[] | FeeRecipientDenyList,
): deny is FeeRecipientDenyList => !Array.isArray(deny);

export type ServiceFeeVerdict =
  | { action: 'ok' }
  | { action: 'warn'; message: string }
  | { action: 'refuse'; message: string };

export const judgeServiceFeeRecipient = (
  nodeEnv: string,
  input: ServiceFeeInput,
  deny: readonly string[] | FeeRecipientDenyList = [],
): ServiceFeeVerdict => {
  const problems = serviceFeeRecipientProblems(input, deny);
  if (problems.length === 0) return { action: 'ok' };
  const message = `Operator fee configuration is unusable: ${problems.join('; ')}.`;
  return nodeEnv === 'production'
    ? { action: 'refuse', message: `Refusing to start in production. ${message}` }
    : { action: 'warn', message: `${message} The operator fee is off.` };
};

/**
 * Called at configuration load (configuration.module.ts, every process) with
 * the merged env file + process environment: throws on refuse, warns
 * otherwise.
 */
export const enforceServiceFeeRecipient = (
  config: Record<string, unknown>,
  warn: (message: string) => void = (message) =>
    new Logger('ServiceFee').warn(message),
): void => {
  const text = (name: string) =>
    typeof config[name] === 'string' ? (config[name] as string) : undefined;
  // the configured Seaport contracts; the currency contracts live in the
  // database and are checked at API start (marketplace-contracts.ts)
  const verdict = judgeServiceFeeRecipient(
    text('NODE_ENV') || 'development',
    { address: text('SERVICE_FEE_ADDRESS'), rate: text('SERVICE_FEE_RATE') },
    parseAddressList(text('CHAIN_SEAPORT_ADDRESS')),
  );
  if (verdict.action === 'refuse') throw new Error(verdict.message);
  if (verdict.action === 'warn') warn(verdict.message);
};
