/**
 * Does the connected account own the asset? Always a boolean: the price box
 * renders `{isErc1155 && isOwner && ...}`, and a numeric 0 (a balance or an
 * owner count) there shows up as a stray "0" above the price.
 */
export const isAssetOwner = ({
  isErc1155,
  erc1155Balance,
  owners,
  address,
}: {
  isErc1155: boolean;
  /** the balance hook answers `false` while it has no account */
  erc1155Balance?: bigint | number | boolean;
  owners?: { address?: string }[];
  address?: string;
}): boolean =>
  isErc1155
    ? typeof erc1155Balance !== 'boolean' &&
      erc1155Balance !== undefined &&
      erc1155Balance > 0
    : !!owners?.length &&
      !!address &&
      address.toLowerCase() === owners[0]?.address?.toLowerCase();
