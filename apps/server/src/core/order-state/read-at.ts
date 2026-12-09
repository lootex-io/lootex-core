/**
 * Review 6 X2 (class: "every chain read that decides order state is
 * pinned"). Which block a chain read must be valid for is a REQUIRED
 * argument of every read helper of OrderStateService (`call`, `readChain`,
 * `getErc721OwnerOnChain`, `getErc1155BalanceOnChain`,
 * `getOrderStatusOnChain`, `getCounterAt`); there is no default, so a read
 * that names no block can not be written. The read is made at the head of a
 * node that has reached the required block, pinned to that head; a node
 * that is behind it is a TransientError (retried, never decided from). So a
 * "not owner / not approved / counter lower / insufficient balance" verdict
 * always comes from a state at least as new as the block the caller needed,
 * and from an older one it is transient, never terminal.
 *
 * The required block is the largest of
 *   - what the caller names (`atLeastBlock`): the block of the event being
 *     applied (pollers, PUT orders/sync, retries of failed side
 *     re-derivations: the event block stored with the dead letter);
 *   - the latest block the server has observed (`observedBlock`: the
 *     pollers' saved progress in the database, blocks already confirmed),
 *     always - also for `{ observed }`, the read paths and the creation-time
 *     checks of POST orders, which know no block of their own;
 *   - for a re-derivation of a stored order, the block its current state was
 *     derived from (`seaport_order.chain_read_block`: at least the block of
 *     its creation-time reads), so a decision never rests on a read older
 *     than the one it replaces.
 * Model: specs/OrderLifecycle.tla "pinnedReads", OrderLifecycle.lag*.cfg.
 *
 * `{ head }` is only for reads whose answer decides no order state (a
 * contract's ERC-165 interfaces, a figure shown to a user): the head of
 * whatever node answers. The decision helpers do not accept it (type
 * `DecisionReadAt`).
 */
export type DecisionReadAt =
  | { readonly atLeastBlock: number; readonly reason: string; readonly strict?: true }
  | { readonly observed: true; readonly reason: string; readonly strict?: true };

export type ReadAt = DecisionReadAt | { readonly head: true; readonly reason: string };

/** At the block of an event (or a stored read) and the latest observed one. */
export const atBlock = (block: number, reason: string): DecisionReadAt => {
  if (!Number.isSafeInteger(block) || block < 0) {
    throw new Error(`atBlock(${block}): not a block number (${reason})`);
  }
  return { atLeastBlock: block, reason };
};

/** At the latest block the server has observed (read paths, POST orders). */
export const atObserved = (reason: string): DecisionReadAt => ({ observed: true, reason });

/**
 * Review 8 Z10: a creation-time (POST orders) or sync (GET / PUT
 * orders/sync) decision. The progress-ahead clamp of
 * OrderStateService.openReadSession (Y6) is never applied to it: while every
 * head is below the latest observed block it answers "behind" (503 / the
 * event retried), never a decision from a head below a block the pollers
 * have already consumed. Model: specs/ReadSession.tla "strictNoClamp", R7.
 */
export const strictly = (at: DecisionReadAt): DecisionReadAt => ({ ...at, strict: true });

/** Any node's head: for reads that decide no order state. */
export const atAnyHead = (reason: string): ReadAt => ({ head: true, reason });

export const isHeadRead = (at: ReadAt): at is Extract<ReadAt, { head: true }> =>
  (at as { head?: boolean }).head === true;

/** The block the caller names (0 when it names none: observed only). */
export const namedBlock = (at: DecisionReadAt): number =>
  'atLeastBlock' in at ? at.atLeastBlock : 0;

/** A read made: the value, and the block (node head) it was made at. */
export interface ReadResult<T> {
  value: T;
  block: number;
}
