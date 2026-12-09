import { type Asset, isErc1155Asset } from '@/sdk/exports/asset';
import { parseUnits } from '../purchase/quantity';

/**
 * The units the transfer modal moves of each asset (review 5, orchestrator
 * default (b), NOT yet confirmed by the product owner): for an ERC-1155 item
 * its quantity field — 1 until something is typed, a whole number kept
 * within [1, held], null for typed text that is not one (X23) — and always 1 for an ERC-721 item. `held` is the
 * sender's balance where it was read already; the SDK reads it again and
 * refuses more (sdk/asset/batch-transfer.ts).
 */
export const transferAmounts = (
  assets: readonly Asset[],
  typed: Readonly<Record<string, string>>,
  held: Readonly<Record<string, bigint>>,
): (bigint | null)[] =>
  assets.map((asset) => {
    if (!isErc1155Asset(asset)) return 1n;
    const text = typed[asset.assetId];
    // X23: typed text that is not a whole number >= 1 is null (the modal says
    // why and disables Send), never silently one unit; nothing typed is 1
    const wanted = text === undefined ? 1n : parseUnits(text);
    if (wanted === null) return null;
    const max = held[asset.assetId];
    return max !== undefined && max >= 1n && wanted > max ? max : wanted;
  });
