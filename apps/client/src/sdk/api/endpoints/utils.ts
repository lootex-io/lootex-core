/**
 * What the server does without `page` / `limit` (product default, review 6):
 * page 1, 20 items (clamped to the route's maximum). The server's
 * PAGINATION_DEFAULTS (apps/server/src/common/validators/query-fields.ts)
 * say the same; e2e/tests/30-client-contract sends a list request without
 * them and checks the answer's pagination against these.
 */
export const PAGINATION_DEFAULTS = { page: 1, limit: 20 } as const;

/** `page` / `limit` are optional: the server applies PAGINATION_DEFAULTS. */
export type PaginatedParams<T = object> = T & {
  page?: number;
  limit?: number;
};

export type PaginatedResponse<T, K extends string = 'items'> = {
  pagination: {
    page: number;
    totalPage: number;
    limitPerPage: number;
    count: number;
  };
} & {
  [Key in K]: T[];
};

export const fileToFormData = (file: File) => {
  const formData = new FormData();
  formData.append('file', file);
  return formData;
};
