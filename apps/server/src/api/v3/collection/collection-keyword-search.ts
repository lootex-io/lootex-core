import { Op, OrderItem, WhereOptions } from 'sequelize';
import { Sequelize } from 'sequelize-typescript';

/**
 * Collection keyword search (review 3, T1). The keywords of
 * `GET explore/collections` and `GET collections/personal` used to be quoted
 * with the `escape-sql-string` package and pasted into a
 * `sequelize.literal('CASE WHEN … ILIKE <quoted> …')` ORDER BY; an empty
 * keyword list produced `CASE WHEN  THEN` (a 500 that returned the SQL), a NUL
 * broke the wire protocol, and the quoting was only correct while
 * `standard_conforming_strings` is on.
 *
 * Here no SQL text is written at all: the filter and the "name matches first"
 * ranking are Sequelize `where` / `fn` / `col` structures, so every keyword is
 * a value that Sequelize renders for the PostgreSQL dialect, like every other
 * value in a `where`. The column names are constants.
 *
 * `%`, `_` and `\` in a keyword are matched literally (LIKE's default escape
 * character is `\`). One pass, no callback (review 5, GAP 2: linear and
 * cheap on a long keyword).
 */
export const likeLiteral = (text: string): string =>
  text.replace(/[\\%_]/g, '\\$&');

const NAME = 'Collection.name';

export type KeywordSearch = {
  /** AND over the keywords of (name ILIKE / address prefix / similarity) */
  where: WhereOptions;
  /** rows whose name contains any keyword first */
  order: OrderItem;
};

/**
 * `undefined` when there is nothing to search for (no keywords, or only
 * empty ones): the caller then neither filters nor ranks.
 */
export const collectionKeywordSearch = (
  keywords: readonly string[] | undefined,
): KeywordSearch | undefined => {
  const words = (keywords ?? []).filter(
    (k): k is string => typeof k === 'string' && k.length > 0,
  );
  if (words.length === 0) return undefined;

  const where: WhereOptions = {
    [Op.and]: words.map((keyword) => ({
      [Op.or]: [
        { '$Collection.name$': { [Op.iLike]: `%${likeLiteral(keyword)}%` } },
        {
          '$Collection.contract_address$': {
            [Op.like]: `${likeLiteral(keyword.toLowerCase())}%`,
          },
        },
        Sequelize.where(
          Sequelize.fn('similarity', Sequelize.col(NAME), keyword),
          Op.gt,
          0.2,
        ),
      ],
    })),
  };

  // COALESCE(name ILIKE ANY (ARRAY[…]), false) is true for a name match;
  // true sorts after false, so DESC puts the matches first
  const order: OrderItem = [
    Sequelize.fn(
      'COALESCE',
      Sequelize.where(Sequelize.col(NAME), {
        [Op.iLike]: {
          [Op.any]: words.map((keyword) => `%${likeLiteral(keyword)}%`),
        },
      }),
      false,
    ),
    'DESC',
  ];

  return { where, order };
};
