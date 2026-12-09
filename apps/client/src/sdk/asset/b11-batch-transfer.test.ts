/**
 * Review 4, B11 (client transfer): the transfer moves the token of the
 * asset's OWN contract (not the collection's contract address), approvals
 * are asked for the contracts actually moved, and the zero address or the
 * sender itself is never a recipient.
 */
import { decodeFunctionData, erc721Abi, zeroAddress } from 'viem';
import { batchTransferAbi } from '../abi/batch-transfer';
import { erc1155Abi } from '../abi/erc1155';
import { describe, expect, it, vi } from 'vitest';
import type { Client } from '../client/index';
import { batchTransfer, transferRecipientError } from './batch-transfer';
import type { Asset } from './types';

const chainId = 1868;
const from = '0x1000000000000000000000000000000000000001' as const;
const to = '0x2000000000000000000000000000000000000002' as const;
const nft = '0x0721000000000000000000000000000000000721' as const;
const collectionContract = '0x0722000000000000000000000000000000000722' as const;

const asset = (tokenId: string) =>
  ({
    contractAddress: nft,
    // a mislinked collection row: its contract is another one
    collectionContractAddress: collectionContract,
    contractType: 'ERC721',
    assetTokenId: tokenId,
  }) as unknown as Asset;

const clientApproving = () => {
  const readContract = vi.fn(async (_: { address: string }) => false);
  return {
    readContract,
    client: { getPublicClient: () => ({ readContract }) } as unknown as Client,
  };
};

describe('B11: batchTransfer', () => {
  it('one item: safeTransferFrom on the asset\'s own contract', async () => {
    const { client } = clientApproving();
    const { actions } = await batchTransfer({ client, chainId, from, to, assets: [asset('7')] });
    const tx = await actions[0].buildTransaction();
    expect(tx.to.toLowerCase()).toBe(nft);
    const decoded = decodeFunctionData({ abi: erc721Abi, data: tx.data as `0x${string}` });
    expect(decoded.args).toEqual([from, to, 7n]);
  });

  it('several items: the approval is read and asked for the contract the transfers move', async () => {
    const { client, readContract } = clientApproving();
    const { actions } = await batchTransfer({
      client,
      chainId,
      from,
      to,
      assets: [asset('7'), asset('8')],
    });
    expect(readContract.mock.calls.map(([call]) => call.address.toLowerCase())).toEqual([nft]);
    const approvals = actions.filter((action) => action.type === 'approve');
    expect(approvals.map((a) => (a as { token: string }).token.toLowerCase())).toEqual([nft]);
  });

  it('the zero address, the sender itself or a non-address is refused', async () => {
    const { client } = clientApproving();
    for (const bad of [zeroAddress, from, from.toUpperCase().replace('0X', '0x'), '0x1234']) {
      expect(transferRecipientError(bad, from)).toBeDefined();
      await expect(
        batchTransfer({ client, chainId, from, to: bad as `0x${string}`, assets: [asset('7')] }),
      ).rejects.toThrow();
    }
    expect(transferRecipientError(to, from)).toBeUndefined();
  });
});

/**
 * Review 5, orchestrator default (b), NOT yet confirmed by the product owner:
 * an ERC-1155 transfer moves the quantity the user typed (default 1, at most
 * what the sender holds on chain), not always one unit.
 */
describe('ERC-1155 transfer quantity', () => {
  const erc1155 = '0x1155000000000000000000000000000000001155' as const;
  const semi = (tokenId: string) =>
    ({ contractAddress: erc1155, contractType: 'ERC1155', assetTokenId: tokenId }) as unknown as Asset;
  /** isApprovedForAll: false; balanceOf: `held` */
  const clientHolding = (held: bigint) => {
    const readContract = vi.fn(async (call: { functionName: string }) =>
      call.functionName === 'balanceOf' ? held : false,
    );
    return { readContract, client: { getPublicClient: () => ({ readContract }) } as unknown as Client };
  };

  it('one item: safeTransferFrom moves the amount asked for', async () => {
    const { client } = clientHolding(10n);
    const { actions } = await batchTransfer({ client, chainId, from, to, assets: [semi('5')], amounts: [3n] });
    const tx = await actions[0].buildTransaction();
    const decoded = decodeFunctionData({ abi: erc1155Abi, data: tx.data as `0x${string}` });
    expect(decoded.functionName).toBe('safeTransferFrom');
    expect(decoded.args).toEqual([from, to, 5n, 3n, '0x']);
  });

  it('without an amount: one unit', async () => {
    const { client } = clientHolding(10n);
    const { actions } = await batchTransfer({ client, chainId, from, to, assets: [semi('5')] });
    const decoded = decodeFunctionData({
      abi: erc1155Abi,
      data: (await actions[0].buildTransaction()).data as `0x${string}`,
    });
    expect(decoded.args?.[3]).toBe(1n);
  });

  it('several items: each transfer item carries its amount', async () => {
    const { client } = clientHolding(10n);
    const { actions } = await batchTransfer({
      client,
      chainId,
      from,
      to,
      assets: [semi('5'), asset('7')],
      amounts: [4n, 1n],
    });
    const transfer = actions.find((action) => action.type === 'batchTransfer');
    const decoded = decodeFunctionData({
      abi: batchTransferAbi,
      data: (await transfer?.buildTransaction())?.data as `0x${string}`,
    });
    const [[{ items }]] = decoded.args as unknown as [[{ items: { identifier: bigint; amount: bigint }[] }]];
    expect(items.map((item) => [item.identifier, item.amount])).toEqual([
      [5n, 4n],
      [7n, 1n],
    ]);
  });

  it('more than held (read on chain), zero, or more than one ERC-721 is refused', async () => {
    const { client } = clientHolding(2n);
    await expect(
      batchTransfer({ client, chainId, from, to, assets: [semi('5')], amounts: [3n] }),
    ).rejects.toThrow(/holds 2/);
    await expect(
      batchTransfer({ client, chainId, from, to, assets: [semi('5')], amounts: [0n] }),
    ).rejects.toThrow();
    await expect(
      batchTransfer({ client, chainId, from, to, assets: [asset('7')], amounts: [2n] }),
    ).rejects.toThrow();
    await expect(
      batchTransfer({ client, chainId, from, to, assets: [semi('5'), semi('6')], amounts: [1n] }),
    ).rejects.toThrow();
  });
});
