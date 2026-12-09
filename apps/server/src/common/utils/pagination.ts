import { PAGINATION_DEFAULTS } from '@/common/validators/query-fields';
import { RESTRICTED_LIMIT } from './constants';

/**
 * The list answer's pagination. The interceptors pass what they parsed of
 * the RAW query (they run before the validation pipe), so an absent `page` /
 * `limit` arrives as NaN: it is the documented default (review 6 product
 * default, PAGINATION_DEFAULTS — the value the validated DTO, and so the
 * query, used).
 */
export function pagination(
  total: number,
  page: number = PAGINATION_DEFAULTS.page,
  limit: number = PAGINATION_DEFAULTS.limit,
) {
  if (!Number.isFinite(page)) page = PAGINATION_DEFAULTS.page;
  if (!Number.isFinite(limit)) limit = PAGINATION_DEFAULTS.limit;
  try {
    return {
      page,
      limitPerPage: limit,
      count: total,
      totalPage: Math.ceil(total / limit) || 0,
    };
  } catch (err) {
    throw new TypeError('pagination format error: ' + err.message);
  }
}

export function parseLimit(limit: string) {
  try {
    return parseInt(limit, 10) > RESTRICTED_LIMIT
      ? RESTRICTED_LIMIT
      : parseInt(limit, 10);
  } catch (err) {
    throw new TypeError('limit format error: ' + err.message);
  }
}
