import { ethers } from 'ethers';

/**
 * Review 7 Y4: the reads of ONE derivation of an order's state, all pinned
 * to one block (`block`: the head of a node at or past the required block,
 * read once by OrderStateService.openReadSession). A consistent snapshot of
 * the chain, and one eth_blockNumber per derivation instead of one per read.
 * Model: specs/ReadSession.tla (`oneHead`).
 */
/** What a derivation reads the chain for: a stored order, or one POST orders is about to store. */
export interface ChainOrderDraft {
  hash: string;
  offerer: string;
  exchangeAddress: string;
  conduitKey: string;
  SeaportOrderAssets: {
    side: number;
    itemType: number;
    token: string;
    identifierOrCriteria: string;
    startAmount: string;
  }[];
}

/** the reads of one derivation (see the top of this file) */
export class ReadSession {
  private timestamp?: Promise<number>;

  constructor(
    private readonly reader: {
      pinnedCall(
        chainId: number,
        block: number,
        to: string,
        abi: ethers.utils.Interface,
        method: string,
        args: unknown[],
      ): Promise<any>; // eslint-disable-line @typescript-eslint/no-explicit-any
      blockTimestamp(chainId: number, block: number): Promise<number>;
    },
    readonly chainId: number,
    readonly block: number,
    readonly reason: string,
  ) {}

  /** one eth_call at the session's block (retried there; a revert is thrown at once) */
  call(to: string, abi: ethers.utils.Interface, method: string, args: unknown[]) {
    return this.reader.pinnedCall(this.chainId, this.block, to, abi, method, args);
  }

  /** the timestamp of the session's block (read once) */
  blockTimestamp(): Promise<number> {
    this.timestamp ??= this.reader.blockTimestamp(this.chainId, this.block);
    return this.timestamp;
  }
}
