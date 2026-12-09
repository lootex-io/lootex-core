import { Inject, Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy, Optional } from '@nestjs/common';
import { QueryTypes } from 'sequelize';
import { Sequelize } from 'sequelize-typescript';
import { ActiveChainConfig } from '@/common/utils/chain.config';
import { env } from '@/configuration/env';
import { parseAddressList } from '@/configuration/address-list';
import { judgeServiceFeeRecipient } from '@/configuration/service-fee';
import { ZERO_ADDRESS, deniedFeeRecipient } from '@/core/order-shape/order-shape';
import { addressOfSql } from '@/core/dao/castable';
import { ProviderTokens } from '@/model/providers';
import { CacheService } from '@/common/cache/cache.service';
import { ResponseCacheService } from '@/common/cache/response-cache.service';
import { FeeAnswerCache, purgeCollectionFeeAnswers } from '@/api/v3/collection/collection-fee-cache';
import { StartupJob, StartupJobRunner } from '@/core/startup-jobs/startup-job-runner';

/**
 * Contracts that must never receive a fee (orchestrator default of review 4,
 * decision 40, extended in review 5 by decision 49; NOT yet confirmed by the
 * product owner): a fee paid to the exchange or to a currency contract is
 * lost. The rule itself is `deniedFeeRecipient` of core/order-shape (shared
 * with the client); this file reads the lists.
 *
 *   marketplaceContractAddresses()            the configured Seaport
 *                                             contracts (CHAIN_SEAPORT_ADDRESS),
 *                                             lower case; synchronous
 *   currencyContractAddresses(sequelize)      every currency contract of the
 *                                             configured chain (`currency`
 *                                             table; not the native zero
 *                                             address) — decision 49
 *   wrappedNativeAddresses(sequelize)         only the wrapped native token(s)
 *                                             (is_wrapped)
 *   marketplaceContractAddressesWithWrapped(sequelize)   Seaport + every
 *                                             currency contract (name kept
 *                                             for its callers)
 *
 * For PUT collections (creator fee recipient) add the collection's own
 * contract.
 *
 * Review 6, X8: the addresses are read through core/dao/castable.ts
 * (`addressOfSql`, never `convert_from`): a currency row a migration kept with
 * a value that is not an address (not even UTF-8) is skipped, it no longer
 * makes the statement - and with it the API start - fail.
 */
export const marketplaceContractAddresses = (
  seaportList: string = (env.chainSeaportAddresses() ?? []).join(','),
): string[] => [...new Set(parseAddressList(seaportList))];

type QueryRunner = Pick<Sequelize, 'query'>;

/** a currency row's canonical address, NULL when it holds none (X8) */
const CURRENCY_ADDRESS_SQL = addressOfSql('c.address');

export const wrappedNativeAddresses = async (
  sequelize: QueryRunner,
  chainId: number = ActiveChainConfig.id,
): Promise<string[]> => {
  const rows = (await sequelize.query(
    `SELECT ${CURRENCY_ADDRESS_SQL} AS address
       FROM currency c
       JOIN blockchain b ON b.id = c.blockchain_id
      WHERE b.chain_id = :chainId
        AND c.is_wrapped = true
        AND c.deleted_at IS NULL`,
    { replacements: { chainId }, type: QueryTypes.SELECT },
  )) as { address: string | null }[];
  return rows
    .map((row) => row.address)
    .filter((address): address is string => typeof address === 'string' && address !== '');
};

/** Decision 49: every currency contract of the configured chain (not the native currency's zero address). */
export const currencyContractAddresses = async (
  sequelize: QueryRunner,
  chainId: number = ActiveChainConfig.id,
): Promise<string[]> => {
  const rows = (await sequelize.query(
    `SELECT ${CURRENCY_ADDRESS_SQL} AS address
       FROM currency c
       JOIN blockchain b ON b.id = c.blockchain_id
      WHERE b.chain_id = :chainId
        AND c.deleted_at IS NULL`,
    { replacements: { chainId }, type: QueryTypes.SELECT },
  )) as { address: string | null }[];
  return [
    ...new Set(
      rows
        .map((row) => row.address)
        .filter(
          (address): address is string =>
            typeof address === 'string' && address !== '' && address !== ZERO_ADDRESS,
        ),
    ),
  ];
};

export const marketplaceContractAddressesWithWrapped = async (
  sequelize: QueryRunner,
): Promise<string[]> => [
  ...new Set([
    ...marketplaceContractAddresses(),
    ...(await currencyContractAddresses(sequelize)),
  ]),
];

/**
 * API start: SERVICE_FEE_ADDRESS against every currency contract of the
 * configured chain (database, decision 49; the Seaport addresses are checked
 * at configuration load). Production: the API does not start (main.ts exits
 * 1). Other modes: one warning; the fee is NOT switched off by this check
 * (SERVICE_FEE_RATE is fixed at load), which is why production refuses.
 * Registered in ContractModule (part of AppModule).
 */
@Injectable()
export class ServiceFeeRecipientBootCheck implements OnApplicationBootstrap {
  private readonly logger = new Logger('ServiceFee');

  constructor(
    @Inject(ProviderTokens.Sequelize)
    private readonly sequelize: QueryRunner,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    const address = env.serviceFeeAddress();
    if (!address) return;
    const currencies = await currencyContractAddresses(this.sequelize);
    const verdict = judgeServiceFeeRecipient(
      env.nodeEnv(),
      { address, rate: env.serviceFeeRate() },
      { currencies },
    );
    if (verdict.action === 'refuse') throw new Error(verdict.message);
    if (verdict.action === 'warn') this.logger.warn(verdict.message);
  }
}

/** what `disableRefusedCreatorFeeRecipients` switched off, one entry per collection */
export type DisabledCreatorFee = {
  id: string;
  slug: string;
  recipient: string;
  reason: string;
};

/** the `migration` value of the report rows this start-up step writes */
export const CREATOR_FEE_RECIPIENT_REPORT = 'api-start:creator-fee-recipient';

/**
 * Decision 58 (review 6, orchestrator default, NOT yet confirmed by the
 * product owner): a collection of the configured chain whose creator fee is
 * on and whose STORED recipient the deny-list now refuses (decisions 40, 49:
 * a Seaport contract, a currency contract of the chain, the collection's own
 * contract; a fee paid there is lost) gets its creator fee switched off
 * (`is_creator_fee = false`; fee and recipient are kept for the owner to
 * see), and every such collection is REPORTED:
 *   - one row in `migration_quarantine` (migration =
 *     CREATOR_FEE_RECIPIENT_REPORT, action 'disabled', row_id = collection
 *     id, old_value = recipient, reason names the slug and what the
 *     recipient is) - the operator's upgrade report (README "Operator notes");
 *   - one warning per collection in the API log.
 * The owner turns the fee on again with another recipient (PUT
 * collections/:slug refuses the stored one while the fee is active, X15).
 *
 * At every API start (the deny-list depends on the configuration and on the
 * currency table, which a migration does not know), idempotent: a collection
 * already switched off is not looked at again. Each collection is switched
 * off and reported in one statement (`WHERE is_creator_fee`): two API
 * processes starting together report it once.
 */
export const disableRefusedCreatorFeeRecipients = async (
  sequelize: QueryRunner,
  chainId: number = ActiveChainConfig.id,
  exchanges: readonly string[] = marketplaceContractAddresses(),
): Promise<DisabledCreatorFee[]> => {
  const currencies = await currencyContractAddresses(sequelize, chainId);
  const candidates = (await sequelize.query(
    `SELECT id, slug, creator_fee_address AS recipient, contract_address AS "contractAddress"
       FROM collections
      WHERE chain_id = :chainId
        AND is_creator_fee = true
        AND creator_fee_address IS NOT NULL
        AND deleted_at IS NULL`,
    { replacements: { chainId }, type: QueryTypes.SELECT },
  )) as { id: string; slug: string; recipient: string; contractAddress: string | null }[];
  const disabled: DisabledCreatorFee[] = [];
  for (const row of candidates) {
    const reason = deniedFeeRecipient(row.recipient, {
      exchanges,
      currencies,
      collectionContract: row.contractAddress,
    });
    if (!reason) continue;
    const text = `collection ${row.slug}: creator fee recipient ${row.recipient} is ${reason}; creator fee switched off (decision 58), the owner must set another recipient`;
    const changed = (await sequelize.query(
      `WITH off AS (
         UPDATE collections SET is_creator_fee = false, updated_at = now()
          WHERE id = :id AND is_creator_fee = true
         RETURNING id
       )
       INSERT INTO migration_quarantine (migration, table_name, row_id, column_name, action, old_value, new_value, reason)
       SELECT :migration, 'collections', id::text, 'is_creator_fee', 'disabled', :recipient, 'false', :reason
         FROM off
       RETURNING row_id`,
      {
        replacements: {
          id: row.id,
          migration: CREATOR_FEE_RECIPIENT_REPORT,
          recipient: row.recipient,
          reason: text,
        },
        type: QueryTypes.SELECT,
      },
    )) as { row_id: string }[];
    if (changed.length > 0) {
      disabled.push({ id: row.id, slug: row.slug, recipient: row.recipient, reason });
    }
  }
  return disabled;
};

/**
 * API start: decision 58 (`disableRefusedCreatorFeeRecipients`), a start-up
 * JOB (review 8, Z5 / class rule A4: core/startup-jobs): retried every 30 s
 * until a run of it completed after this start - a failure (the database),
 * a held lock or a Redis error no longer waits for the next start. Never
 * stops the API (the order path refuses nothing because of it; PUT
 * collections refuses the recipient while the fee is active).
 *
 * Review 8, Z13: a collection whose fee it switched off has its cached
 * answers purged (`purgeCollectionFeeAnswers`, the helper every writer of
 * the fee columns uses): as found the asset / collection answers kept the
 * old fee for up to 24 h and clients kept building orders with it. A purge
 * the cache store did not take is owed (`progress.purgeOwed`, kept in
 * `startup_job`): the job is not done until it went through.
 * Registered in ContractModule next to ServiceFeeRecipientBootCheck.
 */
export const CREATOR_FEE_RECIPIENT_JOB = 'creator-fee-recipients';

export const creatorFeeRecipientJob = (deps: {
  sequelize: QueryRunner;
  responseCache?: FeeAnswerCache;
  logger: Pick<Logger, 'warn'>;
}): StartupJob => ({
  name: CREATOR_FEE_RECIPIENT_JOB,
  run: async ({ previous }) => {
    const disabled = await disableRefusedCreatorFeeRecipients(deps.sequelize);
    for (const entry of disabled) {
      deps.logger.warn(
        `collection ${entry.slug}: creator fee switched off, its recipient ${entry.recipient} is ${entry.reason} (decision 58; listed in migration_quarantine, migration '${CREATOR_FEE_RECIPIENT_REPORT}')`,
      );
    }
    const owed = disabled.length > 0 || previous?.purgeOwed === true;
    if (!owed) return { progress: { disabled: 0 } };
    const purge = await purgeCollectionFeeAnswers(deps.responseCache);
    if (!purge.ok) {
      return {
        complete: false,
        progress: { disabled: disabled.length, purgeOwed: true, slugs: disabled.map((d) => d.slug) },
      };
    }
    return { progress: { disabled: disabled.length, purgedAnswers: purge.deleted } };
  },
});

@Injectable()
export class CreatorFeeRecipientStartupCheck implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger('CreatorFee');
  private runner?: StartupJobRunner;

  constructor(
    @Inject(ProviderTokens.Sequelize)
    private readonly sequelize: QueryRunner,
    @Optional() private readonly cacheService?: CacheService,
    @Optional() private readonly responseCache?: ResponseCacheService,
  ) {}

  onApplicationBootstrap(): void {
    this.runner = new StartupJobRunner({
      sequelize: this.sequelize,
      locks: this.cacheService,
      logger: this.logger,
      jobs: [creatorFeeRecipientJob({ sequelize: this.sequelize, responseCache: this.responseCache, logger: this.logger })],
    });
    this.runner.start();
  }

  onModuleDestroy(): void {
    this.runner?.stop();
  }
}
