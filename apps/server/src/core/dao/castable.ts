/**
 * Review 6, X8: THE way a query turns a stored text into a number or an
 * address. Nothing else in apps/server/src casts or decodes a column of the
 * order / currency / contract / collection / asset tables
 * (castable.spec.ts scans the source and fails on a cast or decode outside
 * this file).
 *
 * Why. Those columns hold what users, token metadata or old code wrote. A
 * row a migration could not make canonical is kept as it was and flagged
 * `legacy_quarantined` (migrations 202612080042 / 202612080043): a counter
 * `abc`, an address that is not UTF-8. `convert_from(col, 'utf8')` raises on
 * invalid UTF-8 or a NUL byte; `col::numeric` raises on `abc`; a trait whose
 * display type says "number" may have any value. ONE such row made the whole
 * statement fail: `CounterIncremented` of its maker was parked with every
 * other order of the maker left open, the API start-up fee-recipient check
 * threw, a collection's trait ranges answered 500.
 *
 * A `WHERE NOT legacy_quarantined AND col::numeric < x` does not help:
 * PostgreSQL may evaluate the conditions of a WHERE in any order (it sorts
 * them by estimated cost). What it does guarantee is the order of a CASE:
 * the THEN branch is evaluated only for a row whose WHEN holds (docs,
 * "4.2.14 Expression Evaluation Rules"; the exception, constant folding,
 * does not apply to an expression over a column). So every helper here is
 * either a function that cannot raise (`lootex_bytea_text`: encode(..,
 * 'escape'), migration 202612080040) or a CASE whose WHEN proves the cast
 * can succeed; a row that is not castable gives NULL, which no comparison
 * matches, so it is left out, never an error. Inside an aggregate the CASE
 * must be the aggregate's argument (`SUM(uintOfByteaSql(x))`), never around it.
 *
 * Every argument is a trusted SQL expression written by this code (a
 * column such as `so.counter`, or a bind parameter such as `:address`);
 * never request data. The argument of `uintOfTextSql` / `uintOfByteaSql` /
 * `decimalOfTextSql` must be a COLUMN: Sequelize writes a bind parameter into
 * the statement as a literal, and the planner folds a constant THEN branch
 * before it looks at the WHEN (`CASE WHEN 'abc' ~ .. THEN 'abc'::numeric`
 * raises; castable.dbtest.ts shows both). A parameter is validated in
 * TypeScript and cast with `CAST(:p AS numeric)`.
 */

/** the most decimal digits of a uint256 (2^256 - 1 has 78) */
const UINT_DIGITS = 78;

/**
 * The text of a bytea column that stores text (addresses, hashes, amounts):
 * never raises. ASCII is returned as it is; any other byte as an escape (so a
 * row that is not plain ASCII never matches an address or a number).
 */
export const byteaTextSql = (columnSql: string): string => `lootex_bytea_text(${columnSql})`;

/**
 * The canonical (lower-case `0x` + 40 hex) address held by a bytea column,
 * NULL when it holds no address: never raises. For SELECT / GROUP BY output.
 */
export const addressOfSql = (columnSql: string): string => {
  const textSql = byteaTextSql(columnSql);
  return `lootex_canonical_address(${textSql})`;
};

/**
 * `column` (bytea, an address) holds the address `param` (a bind parameter
 * or text expression). Compares the stored bytes with the canonical text:
 * never raises, uses the column's index. A stored address is canonical (CHECK
 * `<table>_<column>_canonical`, migration 202612080043); a quarantined row
 * whose text is not canonical never matches (the kept row of a duplicate
 * does), which is what every lookup by address wants.
 */
export const addressIsSql = (columnSql: string, paramSql: string): string =>
  `${columnSql} = convert_to(lower(${paramSql}), 'UTF8')`;

/**
 * `column` (bytea, an address) is one of `listParam` (a bind parameter
 * expanded to a list of LOWER-CASE addresses: `IN (:list)`): never raises.
 */
export const addressInSql = (columnSql: string, listParamSql: string): string => {
  const textSql = byteaTextSql(columnSql);
  return `${textSql} IN (${listParamSql})`;
};

/**
 * A uint stored as decimal text (`seaport_order.counter`,
 * `asset_as_eth_account.quantity`) as numeric; NULL when the text is not an
 * unsigned decimal of at most 78 digits: never raises.
 */
export const uintOfTextSql = (expressionSql: string): string =>
  `(CASE WHEN (${expressionSql}) ~ '^[0-9]{1,${UINT_DIGITS}}$' THEN (${expressionSql})::numeric END)`;

/** A uint stored as decimal text in a bytea column (amounts): never raises. */
export const uintOfByteaSql = (columnSql: string): string => uintOfTextSql(byteaTextSql(columnSql));

/**
 * The numeric types a decimal written by somebody else is read as: the
 * integer digits a value may have (p - s), the scale, and the SQL type.
 */
export const DECIMAL_TYPES = {
  /** numeric(78,17): 61 integer digits */
  N78_17: { digits: '{1,61}', integerDigits: 61, scale: 17, type: 'numeric(78,17)' },
  /** numeric(78): 78 integer digits (a fraction is rounded) */
  N78_0: { digits: '{1,78}', integerDigits: 78, scale: 0, type: 'numeric(78)' },
  /** numeric, at most 200 characters */
  NUMERIC: { digits: '+', integerDigits: undefined, scale: undefined, type: 'numeric' },
} as const;

/**
 * A decimal number written by somebody else (an NFT trait whose display type
 * says "number") as DECIMAL_TYPES[kind]; NULL when the text is not a plain
 * decimal that fits: never raises.
 *
 * Review 8, Z7: "fits" is decided AFTER rounding to the type's scale. The
 * regex alone let `9`x61 + `.` + `9`x18 through, which numeric(78,17) rounds
 * up to 10^61: 62 integer digits, SQLSTATE 22003 (a 500 on GET traits). The
 * inner CASE reads the text as unbounded `numeric` (cannot overflow: at most
 * 200 characters, guarded by the outer WHEN) and casts to the bounded type
 * only when the value rounded to its scale is below 10^(integer digits).
 * castable.property.dbtest.ts drives every accessor with generated texts
 * against Postgres.
 */
export const decimalOfTextSql = (
  expressionSql: string,
  type: keyof typeof DECIMAL_TYPES | 'numeric' | { precision: number; scale: number } = 'N78_17',
): string => {
  // the earlier spellings ('numeric', { precision, scale }) name a DECIMAL_TYPES entry
  const kind: keyof typeof DECIMAL_TYPES =
    type === 'numeric'
      ? 'NUMERIC'
      : typeof type === 'string'
        ? type
        : type.precision === 78 && type.scale === 17
          ? 'N78_17'
          : type.precision === 78 && type.scale === 0
            ? 'N78_0'
            : (() => {
                throw new Error(`decimalOfTextSql: no DECIMAL_TYPES entry for numeric(${type.precision},${type.scale})`);
              })();
  // a regex bound is at most 255 (RE_DUP_MAX): the length is limited to 200
  // characters by length() (both tests of the WHEN cannot raise)
  const { digits, integerDigits, scale, type: sqlType } = DECIMAL_TYPES[kind];
  const isDecimal = `length(${expressionSql}) <= 200 AND (${expressionSql}) ~ '^-?[0-9]${digits}([.][0-9]+)?$'`;
  const cast =
    integerDigits === undefined
      ? `(${expressionSql})::${sqlType}`
      : `(CASE WHEN abs(round((${expressionSql})::numeric, ${scale})) < 1e${integerDigits} THEN (${expressionSql})::${sqlType} END)`;
  return `(CASE WHEN ${isDecimal} THEN ${cast} END)`;
};
