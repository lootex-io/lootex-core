import { erc20Abi, erc721Abi, isAddressEqual } from 'viem';
import { erc1155Abi } from '../abi/erc1155';
import type { Client } from '../client/index';
import { buildSeaportApprovalTransaction } from '../marketplace/approval-transaction';
import { ItemType, type OrderComponents } from './types';

export const checkBalancesAndApprovals = async ({
  client,
  accountAddress,
  operator,
  allOrderComponents,
  chainId,
  erc20Approvals = {},
}: {
  client: Client;
  accountAddress: `0x${string}`;
  operator: `0x${string}`;
  allOrderComponents: readonly OrderComponents[];
  chainId: number;
  /**
   * Per lower-case ERC-20 address: the allowance the maker's offers need
   * (`required`, e.g. open offers plus these, see getOfferApprovalAmount) and
   * the amount to approve when it is short (`approve`). Without an entry both
   * are what these orders offer: never an unlimited approval by default.
   */
  erc20Approvals?: Readonly<
    Record<
      string,
      {
        required: bigint;
        approve: bigint;
        /** re-reads open offers and allowance right before approving (T13) */
        approveNow?: () => Promise<bigint>;
      }
    >
  >;
}) => {
  const publicClient = client.getPublicClient({ chainId });

  // unique by token, identifierOrCriteria, itemType
  const uniqueTokens = allOrderComponents
    .flatMap((order) => order.offer)
    .reduce(
      (acc, item) => {
        const existingItem = acc.find(
          (existing) =>
            existing.token === item.token &&
            existing.identifierOrCriteria === item.identifierOrCriteria,
        );

        if (existingItem) {
          existingItem.startAmount = (
            BigInt(existingItem.startAmount) + BigInt(item.startAmount)
          ).toString();
          existingItem.endAmount = (
            BigInt(existingItem.endAmount) + BigInt(item.endAmount)
          ).toString();
          return acc;
        }

        // a copy: the sum must never be written into an order that is
        // about to be signed (G5)
        return acc.concat({ ...item });
      },
      [] as (typeof allOrderComponents)[number]['offer'],
    );

  const erc20ApprovalOf = (item: { token: string; startAmount: string }) => {
    const ownAmount = BigInt(item.startAmount);
    const given = erc20Approvals[item.token.toLowerCase()];
    const approval = given ?? { required: ownAmount, approve: ownAmount };
    if (approval.required < ownAmount || approval.approve < approval.required) {
      throw new Error(
        `Refusing an approval of ${approval.approve} ${item.token}: these orders alone need ${ownAmount}`,
      );
    }
    return approval;
  };
  // checked before any read: a wrong figure fails here, not at approval time
  for (const item of uniqueTokens) {
    if (item.itemType === ItemType.ERC20) erc20ApprovalOf(item);
  }

  const balancesOfUniqueTokens = await Promise.all(
    uniqueTokens.map(async (item) => {
      if (item.itemType === ItemType.NATIVE) {
        return await publicClient.getBalance({
          address: accountAddress,
        });
      }

      if (item.itemType === ItemType.ERC20) {
        return await publicClient.readContract({
          address: item.token,
          abi: erc20Abi,
          functionName: 'balanceOf',
          args: [accountAddress],
        });
      }

      if (
        item.itemType === ItemType.ERC721 ||
        item.itemType === ItemType.ERC721_WITH_CRITERIA
      ) {
        const owner = await publicClient.readContract({
          address: item.token,
          abi: erc721Abi,
          functionName: 'ownerOf',
          args: [BigInt(item.identifierOrCriteria)],
        });

        return isAddressEqual(owner, accountAddress) ? 1n : 0n;
      }

      // 1155
      const balance = await publicClient.readContract({
        address: item.token,
        abi: erc1155Abi,
        functionName: 'balanceOf',
        args: [accountAddress, BigInt(item.identifierOrCriteria)],
      });

      return balance;
    }),
  );

  // erc721 and erc1155 tokens' approvals can be combined
  // as we use isApprovedForAll
  const uniqueContracts = uniqueTokens.reduce(
    (acc, item) => {
      const existingContract = acc.find(
        (existing) => existing.token === item.token,
      );

      if (existingContract) {
        return acc;
      }

      return acc.concat(item);
    },
    [] as typeof uniqueTokens,
  );

  const approvalsOfUniqueContracts = await Promise.all(
    uniqueContracts.map(async (item) => {
      if (item.itemType === ItemType.NATIVE) {
        return true;
      }

      if (item.itemType === ItemType.ERC20) {
        const allowance = await publicClient.readContract({
          address: item.token,
          abi: erc20Abi,
          functionName: 'allowance',
          args: [accountAddress, operator],
        });

        return allowance >= erc20ApprovalOf(item).required;
      }

      return await publicClient.readContract({
        address: item.token,
        abi: erc721Abi,
        functionName: 'isApprovedForAll',
        args: [accountAddress, operator],
      });
    }),
  );

  const approvalActions = approvalsOfUniqueContracts
    .map((approval, index) => {
      if (!approval) {
        const item = uniqueContracts[index];
        return {
          type: 'approve' as const,
          token: item.token,
          identifierOrCriteria: item.identifierOrCriteria,
          itemType: item.itemType,
          operator,
          // operator has to be the configured Seaport, checked by the builder
          buildTransaction: async () => {
            let amount: bigint | undefined;
            if (item.itemType === ItemType.ERC20) {
              const approval = erc20ApprovalOf(item);
              amount = approval.approveNow
                ? await approval.approveNow()
                : approval.approve;
              if (amount < approval.required) {
                throw new Error(
                  `Refusing an approval of ${amount} ${item.token}: ${approval.required} is needed`,
                );
              }
            }
            return buildSeaportApprovalTransaction({
              token: item.token,
              itemType: item.itemType,
              operator,
              amount,
            });
          },
        };
      }
      return undefined;
    })
    .filter((item) => item !== undefined);

  return {
    uniqueTokens,
    balancesOfUniqueTokens,
    uniqueContracts,
    approvalsOfUniqueContracts,
    approvalActions,
  };
};
