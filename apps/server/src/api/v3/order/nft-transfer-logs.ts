import { ethers } from 'ethers';

/**
 * NFT transfers of a transaction receipt, decoded with the event ABIs
 * (review 3, T4 / T11): ERC-721 `Transfer` (tokenId indexed, so four topics;
 * an ERC-20 `Transfer` has the same topic0 and three topics), ERC-1155
 * `TransferSingle` and `TransferBatch`. A log that does not decode as one of
 * them is not a transfer. Amounts and ids come from the ABI decoder, never
 * from slicing `data` by hand (the old code read the ERC-1155 amount from
 * unprefixed hex with BigNumber.js and got NaN for most values).
 *
 * The addresses only say which balances to re-read: owners and balances are
 * always read from the chain (decision 13).
 */
export interface NftTransfer {
  standard: 'ERC721' | 'ERC1155';
  /** lower-case contract address */
  contract: string;
  /** decimal */
  tokenId: string;
  /** lower-case */
  from: string;
  /** lower-case */
  to: string;
  /** decimal; 1 for ERC-721 */
  amount: string;
  logIndex: number;
}

const NFT_EVENTS = new ethers.utils.Interface([
  'event Transfer(address indexed from, address indexed to, uint256 indexed tokenId)',
  'event TransferSingle(address indexed operator, address indexed from, address indexed to, uint256 id, uint256 value)',
  'event TransferBatch(address indexed operator, address indexed from, address indexed to, uint256[] ids, uint256[] values)',
]);

export const ERC721_TRANSFER_TOPIC = NFT_EVENTS.getEventTopic('Transfer');
export const ERC1155_TRANSFER_SINGLE_TOPIC = NFT_EVENTS.getEventTopic('TransferSingle');
export const ERC1155_TRANSFER_BATCH_TOPIC = NFT_EVENTS.getEventTopic('TransferBatch');

interface ReceiptLog {
  address: string;
  topics: string[];
  data: string;
  logIndex: number;
}

/** The NFT transfers one log stands for ([] when it is none). */
export const decodeNftTransfers = (log: ReceiptLog): NftTransfer[] => {
  const topic0 = log?.topics?.[0];
  if (
    topic0 !== ERC721_TRANSFER_TOPIC &&
    topic0 !== ERC1155_TRANSFER_SINGLE_TOPIC &&
    topic0 !== ERC1155_TRANSFER_BATCH_TOPIC
  ) {
    return [];
  }
  // an ERC-20 Transfer: same topic0, the amount in data
  if (topic0 === ERC721_TRANSFER_TOPIC && log.topics.length !== 4) return [];
  let parsed: ethers.utils.LogDescription;
  try {
    parsed = NFT_EVENTS.parseLog(log);
  } catch {
    return [];
  }
  const contract = `${log.address}`.toLowerCase();
  const from = `${parsed.args.from}`.toLowerCase();
  const to = `${parsed.args.to}`.toLowerCase();
  const base = { contract, from, to, logIndex: log.logIndex };
  if (parsed.name === 'Transfer') {
    return [
      { ...base, standard: 'ERC721', tokenId: parsed.args.tokenId.toString(), amount: '1' },
    ];
  }
  if (parsed.name === 'TransferSingle') {
    return [
      {
        ...base,
        standard: 'ERC1155',
        tokenId: parsed.args.id.toString(),
        amount: parsed.args.value.toString(),
      },
    ];
  }
  // by position: `values` is also a method of the decoded Result
  const ids: ethers.BigNumber[] = parsed.args[3];
  const values: ethers.BigNumber[] = parsed.args[4];
  if (ids.length !== values.length) return [];
  return ids.map((id, i) => ({
    ...base,
    standard: 'ERC1155' as const,
    tokenId: id.toString(),
    amount: values[i].toString(),
  }));
};

/** Every NFT transfer of a receipt, in log order. */
export const nftTransfersOf = (logs: ReceiptLog[] | undefined): NftTransfer[] =>
  (logs ?? []).flatMap(decodeNftTransfers);

/**
 * Who handed over the NFT of an accepted offer (T4): the sender of the
 * transfer(s) in this transaction of that contract and token id TO the
 * offer's recipient (the bidder). The fulfiller may name another recipient
 * for the payment, or go through a router, so the event's `recipient` is not
 * the seller. Several senders (a batch of fills of the same token): all of
 * them, so that each one's balance is re-read.
 */
export const sendersOfNft = (
  transfers: NftTransfer[],
  nft: { contract: string; tokenId: string },
  receiver: string,
): string[] => [
  ...new Set(
    transfers
      .filter(
        (t) =>
          t.contract === nft.contract.toLowerCase() &&
          t.tokenId === nft.tokenId &&
          t.to === receiver.toLowerCase(),
      )
      .map((t) => t.from),
  ),
];
