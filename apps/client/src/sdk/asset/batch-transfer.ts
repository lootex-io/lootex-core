import { encodeFunctionData, erc721Abi, isAddress, zeroAddress } from 'viem';
import { batchTransferAbi } from '../abi/batch-transfer';
import { erc1155Abi } from '../abi/erc1155';
import type { Client } from '../client/index';
import { buildApprovalTransaction } from '../marketplace/approval-transaction';
import {
  type CheckedTransaction,
  checkTransaction,
} from '../marketplace/checked-transaction';
import { ItemType } from '../seaport/types';
import { batchTransferConfigs } from './constants';
import { isErc721Asset } from './helpers';
import type { Asset } from './types';

export type BatchTransferApproveAction = {
  type: 'approve';
  operator: `0x${string}`;
  token: `0x${string}`;
  buildTransaction: () => Promise<CheckedTransaction>;
};

export type BatchTransferAction = {
  type: 'batchTransfer';
  assets: Asset[];
  /** units moved of each asset, in the order of `assets` */
  amounts: bigint[];
  recipient: `0x${string}`;
  buildTransaction: () => Promise<CheckedTransaction>;
};

export type BatchTransferExecution = {
  actions: (BatchTransferApproveAction | BatchTransferAction)[];
};

/**
 * Why `to` can not receive a transfer from `from`, or undefined: not an
 * address, the zero address, or the sender itself.
 */
export const transferRecipientError = (to: string, from?: string) => {
  if (!isAddress(to)) return 'Enter a valid recipient address';
  if (to.toLowerCase() === zeroAddress) return 'The zero address can not receive items';
  if (from && to.toLowerCase() === from.toLowerCase()) {
    return 'You already hold these items; enter another address';
  }
  return undefined;
};

/**
 * The units to move of each asset (review 5, orchestrator default (b), NOT
 * yet confirmed by the product owner): `amounts[i]` for an ERC-1155 asset —
 * at least 1 and at most what `from` holds, read on chain — and exactly 1
 * for an ERC-721 one. Without `amounts`, one unit of each.
 */
const checkedAmounts = async (
  client: Client,
  chainId: number,
  from: `0x${string}`,
  assets: Asset[],
  amounts: readonly bigint[] | undefined,
): Promise<bigint[]> => {
  if (amounts !== undefined && amounts.length !== assets.length) {
    throw new Error(`${amounts.length} amount(s) for ${assets.length} item(s)`);
  }
  return Promise.all(
    assets.map(async (asset, index) => {
      const amount = amounts?.[index] ?? 1n;
      if (amount < 1n) {
        throw new Error(`Transfer at least one unit of #${asset.assetTokenId}`);
      }
      if (isErc721Asset(asset)) {
        if (amount !== 1n) {
          throw new Error(`#${asset.assetTokenId} is a single item; it can not move ${amount} units`);
        }
        return amount;
      }
      const held = (await client.getPublicClient({ chainId }).readContract({
        address: asset.contractAddress,
        abi: erc1155Abi,
        functionName: 'balanceOf',
        args: [from, BigInt(asset.assetTokenId)],
      })) as bigint;
      if (amount > held) {
        throw new Error(
          `The sender holds ${held} of #${asset.assetTokenId}; ${amount} can not be transferred`,
        );
      }
      return amount;
    }),
  );
};

export const batchTransfer = async ({
  client,
  chainId,
  from,
  to,
  assets,
  amounts: requested,
}: {
  client: Client;
  chainId: number;
  from: `0x${string}`;
  to: `0x${string}`;
  assets: Asset[];
  /** units of each asset (ERC-1155), in the order of `assets`; default 1 each */
  amounts?: readonly bigint[];
}): Promise<BatchTransferExecution> => {
  if (assets.length === 0) {
    return { actions: [] };
  }
  // B11 (review 4): never to the zero address (OpenZeppelin reverts; other
  // contracts burn) nor back to the sender
  const recipientError = transferRecipientError(to, from);
  if (recipientError) throw new Error(recipientError);
  const amounts = await checkedAmounts(client, chainId, from, assets, requested);

  // single asset transfers bypass approval checks and bulk transfer for efficiency
  if (assets.length === 1) {
    const asset = assets[0];
    const isERC721 = isErc721Asset(asset);
    return {
      actions: [
        {
          type: 'batchTransfer',
          assets,
          amounts,
          recipient: to,
          // a plain safeTransferFrom on the asset's own contract
          buildTransaction: async () =>
            checkTransaction(
              {
                // the asset's own contract (B11: the collection's contract
                // address may name another contract — a token of the same
                // number there would have moved)
                to: asset.contractAddress,
                data: encodeFunctionData({
                  abi: isERC721 ? erc721Abi : erc1155Abi,
                  functionName: 'safeTransferFrom',
                  args: isERC721
                    ? [from, to, BigInt(asset.assetTokenId)]
                    : [from, to, BigInt(asset.assetTokenId), amounts[0], '0x'],
                }),
              },
              {
                to: asset.contractAddress,
                label: "asset's contract",
              },
            ),
        },
      ],
    };
  }

  // several assets go through the chain's transfer helper contract
  const batchTransferConfig = batchTransferConfigs[chainId];
  if (!batchTransferConfig) {
    throw new Error(
      `Transferring several items at once is not supported on chain ${chainId}; transfer them one by one`,
    );
  }
  const { entryPoint, conduit, conduitKey } = batchTransferConfig;

  // as we check isApprovedForAll for each contract address, we need to get unique contract addresses
  const uniqueContractAddresses = [
    // the contracts the transfers below move tokens of (B11: the approvals
    // were read and asked for the collection's contract address instead)
    ...new Set(assets.map((asset) => asset.contractAddress.toLowerCase() as `0x${string}`)),
  ];

  const approvals = await Promise.all(
    uniqueContractAddresses.map(async (contractAddress) => {
      const isApprovedForAll = await client
        .getPublicClient({ chainId })
        .readContract({
          address: contractAddress,
          abi: erc721Abi, // same for erc1155
          functionName: 'isApprovedForAll',
          args: [from, conduit],
        });

      return {
        isApprovedForAll,
        contractAddress,
      };
    }),
  );

  const approvalActions: BatchTransferApproveAction[] = approvals
    .filter(({ isApprovedForAll }) => !isApprovedForAll)
    .map(({ contractAddress }) => {
      return {
        type: 'approve',
        operator: conduit,
        token: contractAddress,
        // operator is the chain's configured transfer conduit
        buildTransaction: async () =>
          buildApprovalTransaction({
            token: contractAddress,
            itemType: ItemType.ERC721, // setApprovalForAll, same for ERC-1155
            operator: batchTransferConfigs[chainId].conduit,
          }),
      };
    });

  const transfers = assets.map((asset, index) => {
    const isERC721 = isErc721Asset(asset);
    const itemType = isERC721 ? 2 : 3;
    const token = asset.contractAddress;
    const identifier = BigInt(asset.assetTokenId);
    const amount = amounts[index];

    return { itemType, token, identifier, amount };
  });

  const transferAction: BatchTransferAction = {
    type: 'batchTransfer',
    assets,
    amounts,
    recipient: to,
    buildTransaction: async () =>
      checkTransaction(
        {
          to: entryPoint,
          data: encodeFunctionData({
            abi: batchTransferAbi,
            functionName: 'bulkTransfer',
            args: [
              [
                {
                  items: transfers,
                  recipient: to,
                  validateERC721Receiver: true,
                },
              ],
              conduitKey,
            ],
          }),
        },
        {
          to: batchTransferConfigs[chainId].entryPoint,
          label: 'configured batch transfer contract',
        },
      ),
  };

  return {
    actions: [...approvalActions, transferAction],
    // For now we only return the actions
    // There might be more methods of execution here
  };
};
