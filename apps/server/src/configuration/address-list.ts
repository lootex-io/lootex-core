/**
 * A comma-separated address list (e.g. CHAIN_SEAPORT_ADDRESS) as lower-case
 * entries, blanks dropped. No imports: read during configuration load.
 */
export const parseAddressList = (text: string | undefined | null): string[] =>
  (text ?? '')
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
