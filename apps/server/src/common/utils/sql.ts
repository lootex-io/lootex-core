/**
 * The name of a Sequelize `:replacement` built from a fixed prefix and loop
 * counters, e.g. `sqlParam('trait_', 2, 0)` -> `trait_2_0`.
 *
 * Lint rule R7 (apps/server/.eslintrc.cjs) allows a call to this helper inside
 * SQL text because it can only return an identifier: the prefix must be a
 * plain identifier and every index a non-negative integer, anything else
 * throws. The value itself always goes into `replacements`.
 */
export const sqlParam = (prefix: string, ...indexes: number[]): string => {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(prefix)) {
    throw new Error(`sqlParam: bad prefix ${JSON.stringify(prefix)}`);
  }
  for (const index of indexes) {
    if (!Number.isSafeInteger(index) || index < 0) {
      throw new Error(`sqlParam: bad index ${JSON.stringify(index)}`);
    }
  }
  return `${prefix}${indexes.join('_')}`;
};
