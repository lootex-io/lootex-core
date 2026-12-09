import {
  CREATOR_FEE_MAX_BPS,
  type FeeRecipientDenyList,
  deniedFeeRecipient,
  formatFeePercent,
  isUsableFeeRecipient,
  parseFeePercent,
} from '@/sdk/exports/order';
import { isAddress } from 'viem';

/** The creator fee cap, as the form shows it ("10"): the shared rule's. */
export const MAX_CREATOR_FEE_PERCENT = formatFeePercent(CREATOR_FEE_MAX_BPS);

/**
 * The creator-fee form of the collection owner (review 4, U2): what may be
 * saved. The same rules as the server and the order builder:
 * - the percentage is a plain decimal of at most 2 decimals between 0 and the
 *   cap (`parseFeePercent`, `CREATOR_FEE_MAX_BPS`);
 * - a fee that is on and above 0 needs a USABLE recipient
 *   (`isUsableFeeRecipient`: never the zero address) that is also a valid
 *   (checksummed, if mixed case) address;
 * - a recipient that is typed but not usable is refused even with the fee
 *   off; a fee that is off with no usable recipient saves no recipient
 *   (`null`) rather than the stored one, which may be the zero address;
 * - decision 49: a recipient on `deny` (the exchange, a currency contract,
 *   the collection's own contract) is refused — a fee sent there is lost.
 *   The server's list is the authority (the PUT answers 400); this one is
 *   what the client knows, and may be smaller.
 * - review 8, Z13: switching the fee OFF (or to 0) is always possible: the
 *   deny-list is not applied to the STORED recipient (`stored`) left
 *   unchanged while the fee is not active - the server switches off a fee
 *   whose stored recipient it refuses (decision 58) and the owner must be
 *   able to save that state from this dialog. A different refused address
 *   is still refused, and turning the fee on checks the address.
 */
export const creatorFeeForm = (
  {
    isEnabled,
    recipient,
    percent,
    stored,
  }: {
    isEnabled: boolean;
    recipient: string;
    percent: string;
    /** the recipient the collection has stored (GET collections/:slug) */
    stored?: string | null;
  },
  deny: FeeRecipientDenyList = {},
) => {
  let feeBps: bigint | undefined;
  try {
    feeBps = parseFeePercent(percent.trim());
    if (feeBps > CREATOR_FEE_MAX_BPS) feeBps = undefined;
  } catch {
    feeBps = undefined;
  }
  const typed = recipient.trim();
  const isRecipientUsable = isUsableFeeRecipient(typed) && isAddress(typed);
  const feeActive = isEnabled && feeBps !== undefined && feeBps > 0n;
  const keepsStored =
    typeof stored === 'string' &&
    stored !== '' &&
    typed.toLowerCase() === stored.toLowerCase();
  const denied =
    isRecipientUsable && (feeActive || !keepsStored)
      ? deniedFeeRecipient(typed, deny)
      : null;
  const recipientError = denied
    ? `This address is ${denied}; a fee sent there is lost.`
    : typed === ''
      ? isEnabled && feeBps !== undefined && feeBps > 0n
        ? 'Enter the wallet address that receives the fee.'
        : undefined
      : isRecipientUsable
        ? undefined
        : 'Enter a valid wallet address (not the zero address).';
  const percentError =
    feeBps === undefined
      ? `Enter a fee between 0 and ${MAX_CREATOR_FEE_PERCENT}% with at most 2 decimals.`
      : undefined;
  const isValid = !percentError && !recipientError;
  return {
    isValid,
    percentError,
    recipientError,
    settings: isValid
      ? {
          isCreatorFee: isEnabled,
          creatorFee: formatFeePercent(feeBps as bigint),
          creatorFeeAddress: isRecipientUsable
            ? (typed as `0x${string}`)
            : null,
        }
      : undefined,
  };
};

/**
 * The `PUT collections/:slug` request of the creator-fee dialog (review 5,
 * V20): the slug (the path) and the three fee fields, nothing else. The
 * server keeps every field a body does not carry; re-sending the GET values
 * of the other fields made a collection whose stored image URL predates the
 * S14 rule (`http://`) unable to change its fee (the PUT answered 400).
 */
export const creatorFeeUpdate = (
  collection: { slug: string },
  settings: NonNullable<ReturnType<typeof creatorFeeForm>['settings']>,
): {
  slug: string;
  isCreatorFee: boolean;
  creatorFee: number;
  creatorFeeAddress: `0x${string}` | null;
} => ({
  slug: collection.slug,
  isCreatorFee: settings.isCreatorFee,
  creatorFee: Number(settings.creatorFee),
  creatorFeeAddress: settings.creatorFeeAddress,
});
