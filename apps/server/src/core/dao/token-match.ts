import { getAddress } from 'ethers/lib/utils';

/**
 * Review 4, U13: how a query of `seaport_order_asset.token` (bytea holding
 * the address text) names one contract. The column holds the text the order
 * was posted with: the canonical lower-case form (lower-case everywhere, a
 * CHECK on new rows) or, in rows written before, the EIP-55 checksummed
 * form. A comparison with one form only (`token = getAddress(x)`) missed the
 * other: a collection's best offer, its counts, and a maker's "disable my
 * orders of this collection" silently found nothing.
 *
 * Both forms are compared, so the (token) index is still used and the match
 * is right before and after the lower-casing migration. The input is
 * validated here, at the boundary: not an address → throws (callers answer
 * 400 or treat it as "no such contract").
 */
export const tokenForms = (address: string): [string, string] => {
  const checksummed = getAddress(`${address}`.toLowerCase());
  return [checksummed.toLowerCase(), checksummed];
};

/** SQL: `soa.token` (alias `soa`) is the contract of the replacements `tokenMatchReplacements` */
export const SOA_TOKEN_MATCH_SQL =
  "soa.token IN (convert_to(:tokenLower, 'utf8'), convert_to(:tokenChecksum, 'utf8'))";

/** the replacements of SOA_TOKEN_MATCH_SQL */
export const tokenMatchReplacements = (
  address: string,
): { tokenLower: string; tokenChecksum: string } => {
  const [tokenLower, tokenChecksum] = tokenForms(address);
  return { tokenLower, tokenChecksum };
};
