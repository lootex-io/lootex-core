/**
 * Operator script (review 4, decided default (g)): audits the token standard
 * stored for every contract row of the configured chain against what the
 * contract itself declares through ERC-165 on the configured RPC.
 *
 *   READ-ONLY. It never writes to the database or the chain, and nothing runs
 *   it automatically (not a cron, not a start-up hook, not part of verify).
 *
 * Why: `contract.schema_name` ("ERC721" / "ERC1155") decides how ownership and
 * balances are read (core/dao/asset-dao.ts) and how a fill is applied. Rows
 * imported by the HEAD-era code could carry a wrong or empty standard; such a
 * row makes the marketplace read the wrong ownership function. The script
 * lists them so that an operator can decide (fixing a row is a manual step).
 *
 * Usage: the compiled script, with the same environment as the API
 * (configs/.env or exported POSTGRES_* and CHAIN_* variables; it reads the
 * database and CHAIN_RPC_URL_MAIN):
 *
 *   docker compose exec backend-api node dist/scripts/audit-contract-standards.js [--all]
 *   # or on a host after `pnpm --filter @lootex-core/server build`, from apps/server:
 *   node dist/scripts/audit-contract-standards.js [--all]
 *
 * Output: one line per contract whose declared standard differs from the
 * stored one ("MISMATCH"), whose stored standard is empty ("MISSING"), or that
 * does not answer supportsInterface ("UNKNOWN": not ERC-165, self-destructed,
 * or the RPC failed); `--all` also prints the matching ones ("OK"). Ends with
 * a summary line `audit-contract-standards: N checked, M mismatch, ...`.
 * Exit code 0 when no MISMATCH / MISSING was found, 1 otherwise, 2 on a
 * configuration / connection error.
 */
import { NestFactory } from '@nestjs/core';
import { Module } from '@nestjs/common';
import { ethers } from 'ethers';
import { QueryTypes, Sequelize } from 'sequelize';
import { ConfigurationModule } from '@/configuration/configuration.module';
import { ConfigurationService } from '@/configuration/configuration.service';
import { ActiveChainConfig } from '@/common/utils/chain.config';
import { ContractType } from '@/core/third-party-api/gateway/constants';
import { enforceRedactionSelfTest } from '@/core/log/redaction-self-test';
import { redactedErrorText } from '@/core/log/process-logging';

// ERC-165 interface ids
const INTERFACE_IDS: Record<string, string> = {
  [ContractType.ERC721]: '0x80ac58cd',
  [ContractType.ERC1155]: '0xd9b67a26',
};

// the report goes to stdout (a script, not a service: no logger)
const out = (line: string) => process.stdout.write(`${line}\n`);
const err = (line: string) => process.stderr.write(`${line}\n`);

@Module({ imports: [ConfigurationModule] })
class AuditModule {}

/** What the contract declares: ERC721, ERC1155, BOTH, NONE, or UNKNOWN (no answer). */
export const declaredStandard = async (
  supports: (interfaceId: string) => Promise<boolean>,
): Promise<string> => {
  try {
    const [is721, is1155] = await Promise.all([
      supports(INTERFACE_IDS[ContractType.ERC721]),
      supports(INTERFACE_IDS[ContractType.ERC1155]),
    ]);
    if (is721 && is1155) return 'BOTH';
    if (is721) return ContractType.ERC721;
    if (is1155) return ContractType.ERC1155;
    return 'NONE';
  } catch {
    return 'UNKNOWN';
  }
};

async function main() {
  const all = process.argv.includes('--all');
  // Review 6 (X1): refuse to run (production) when a secret would survive the log redactor.
  enforceRedactionSelfTest('audit-contract-standards');
  const app = await NestFactory.createApplicationContext(AuditModule, {
    logger: ['error'],
  });
  const config = app.get(ConfigurationService);
  const rpcUrl = ActiveChainConfig.rpc.main[0];
  if (!rpcUrl) {
    err('CHAIN_RPC_URL_MAIN is not set');
    process.exit(2);
  }
  const sequelize = new Sequelize({
    dialect: 'postgres',
    host: config.get('POSTGRES_HOST'),
    port: Number(config.get('POSTGRES_PORT')),
    username: config.get('POSTGRES_USERNAME'),
    password: config.get('POSTGRES_PASSWORD'),
    database: config.get('POSTGRES_DATABASE'),
    logging: false,
  });
  const provider = new ethers.providers.StaticJsonRpcProvider(
    rpcUrl,
    ActiveChainConfig.id,
  );

  // read-only: a SELECT, inside a READ ONLY transaction
  const rows = await sequelize.transaction(async (transaction) => {
    await sequelize.query('SET TRANSACTION READ ONLY', { transaction });
    return (await sequelize.query(
      `SELECT c.id, lootex_bytea_text(c.address) AS address, c.schema_name AS "schemaName"
         FROM contract c
         JOIN blockchain b ON b.id = c.blockchain_id
        WHERE b.chain_id = :chainId AND c.deleted_at IS NULL
        ORDER BY c.created_at`,
      {
        replacements: { chainId: ActiveChainConfig.id },
        type: QueryTypes.SELECT,
        transaction,
      },
    )) as { id: string; address: string; schemaName: string | null }[];
  });

  const counts: Record<string, number> = {
    OK: 0,
    MISMATCH: 0,
    MISSING: 0,
    UNKNOWN: 0,
  };
  for (const row of rows) {
    let declared = 'UNKNOWN';
    if (ethers.utils.isAddress(row.address)) {
      const contract = new ethers.Contract(
        row.address,
        ['function supportsInterface(bytes4) view returns (bool)'],
        provider,
      );
      declared = await declaredStandard((id) =>
        contract.supportsInterface(id),
      );
    }
    const stored = (row.schemaName || '').toUpperCase();
    let verdict: string;
    if (declared === 'UNKNOWN' || declared === 'NONE') verdict = 'UNKNOWN';
    else if (!stored) verdict = 'MISSING';
    else if (declared === stored) verdict = 'OK';
    else verdict = 'MISMATCH';
    counts[verdict] += 1;
    if (verdict !== 'OK' || all) {
      out(
        `${verdict}\tcontract ${row.id}\t${row.address}\tstored ${stored || '-'}\tdeclared ${declared}`,
      );
    }
  }
  out(
    `audit-contract-standards: ${rows.length} checked, ${counts.MISMATCH} mismatch, ${counts.MISSING} missing, ${counts.UNKNOWN} unknown, ${counts.OK} ok (chain ${ActiveChainConfig.id})`,
  );
  await sequelize.close();
  await app.close();
  process.exit(counts.MISMATCH + counts.MISSING > 0 ? 1 : 0);
}

if (require.main === module) {
  main().catch((error) => {
    err(`audit-contract-standards failed: ${redactedErrorText(error)}`);
    process.exit(2);
  });
}
