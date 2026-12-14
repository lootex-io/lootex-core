# Asset / owner sync lifecycle — as implemented

This is the lifecycle **after the fix pass of 2026-12-07** (paths relative to
`apps/server/src/`); the earlier version is in git history. Questions 13–17 are
answered in `decisions.md` as worker defaults, **not confirmed** by the product
owner.

What is stored: one `asset` row per `(token_id, contract_id)`
(`db/migrations/202512180040_asset.sql:29`), and the owners in
`asset_as_eth_account` — one row per `(asset_id, owner_address)`
(`…042_asset_as_eth_account.sql:16`). For an ERC-721 there is **at most one row**
(review 9 S3, invariant S58): the database refuses a second
(`asset_as_eth_account_erc721_one_owner`, partial unique index on `asset_id`
WHERE `erc721`, the flag set by trigger from the contract's `schema_name`,
migration 202612090010), and every writer replaces the owner in one statement
(`core/dao/asset-dao.ts` `replaceErc721Owner`: upsert on `asset_id`) only with a
chain read at least as new as the stored one (`owner_read_block`; a write of
unknown age replaces only a row of unknown age). As found the range sync and
the transfer poller each found no row and each inserted one: two owner rows for
good, and the transfer back to the ghost owner hit the unique key and was
parked (model `specs/AssetOwnership.tla`). For an ERC-1155 one row per holder
with a `quantity`, deleted when it reaches 0.

Review 10 (S61): a write carries the block it is valid for - a reverting
`ownerOf` (burned) the session's head, never 0 - and every chain read is made
at or past the stored `owner_read_block`: after a shallow reorg lowered the
head under it the node is "behind" (transient; the poller's event is retried
and not marked done) until the chain is mined past it, and that read is the
newest truth. Unknown age only fills a missing owner; the provider wallet
refresh deletes only rows that still name its wallet with an unknown-age
owner (model `specs/AssetOwnership.tla`, `AssetOwnership.burn*.cfg`).

Review 11 (U1, S63): a burn log is no longer trusted. A whitelisted contract
may re-mint a burned id (bridge, wrapper), and the log proves only its own
block: the owner is read (`ownerOf`, at or past the poller's head and the
stored read block) like for any transfer, and the token's listings are
re-derived from the chain - a listing is invalidated only when its maker does
not own the token at the block read, never closed without a read (model
`AssetOwnership.remint*.cfg`, as found `burnRead`).

## 1. Asset row

```mermaid
stateDiagram-v2
    [*] --> Unknown
    Unknown --> Known: A1 range sync / A2 live transfer / A3 on demand
    Known --> Known: A2 / A3 refresh metadata + owner
    Unknown --> Unknown: sync failed (failure counted, A5)
    state "Collection suspended (24 h)" as Susp
    Known --> Susp: A5 10th failure in the collection
    Unknown --> Susp: A5
    Susp --> Known: A6 Redis key expires
    Susp --> Unknown: A6
```

## 2. Owner row (ERC-721)

```mermaid
stateDiagram-v2
    [*] --> NoOwnerRow
    NoOwnerRow --> InSync: O1 owner read from chain
    InSync --> Behind: on-chain Transfer
    Behind --> InSync: O1 owner read from chain
    Behind --> Behind: O3 sync failed, checkpoint stays in front of the block
```

There is no transition into a wrong owner any more: nothing writes the owner
from an event argument (the former O2).

## 3. Transition table

| # | transition | trigger | writer | guard | where |
|---|---|---|---|---|---|
| A1 | Unknown → Known, owner written | start of `event-poller-nft-transfer`: for each `ADDRESS:START:END` entry of `NFT_POLLER_WHITELIST_<CHAIN>`, batches of 50 token ids, multicall `ownerOf` + `tokenURI` | nft | a reverting ownerOf skips the token. A reverting tokenURI skips it only outside curated mode; a token whose import fails is tried twice more, then the checkpoint `NFT_RangeSync_…` in `poller_progress_project` stays in front of it (later tokens are still imported; a restart resumes there) | `microservice/event-poller-nft-transfer/event-poller-nft-transfer.service.ts:606`, `:738` |
| A2 / O1 | metadata refreshed (best effort); owner := chain owner; open listings of the token re-derived | `Transfer` / `TransferSingle` / `TransferBatch` log of a whitelisted contract, polled every 5 s in batches of 100 blocks up to `latest − 1 − EVENT_POLLER_CONFIRMATIONS` | nft | contract on the whitelist; one sync per `(chain, contract, token, from, to)` per batch; de-dup key `poller:nft_transfer_synced:…` holds the head block of the last successful sync for 600 s, set only after success (`:528`) | `…event-poller-nft-transfer.service.ts:492`; `core/dao/asset-dao.ts:722` |
| A3 / O1 | Unknown → Known (or refresh) | on demand: `POST orders` for a token without a row; asset detail request for a missing asset; `POST assets/:chain/:contract/:tokenId/sync`; a transfer log of an unknown token in a synced transaction | api | **whitelisted contracts only** when a whitelist is configured (`core/dao/asset-dao.ts:183`); not on `RefreshBlacklist`; metadata readable | `core/dao/asset-dao.ts:145` |
| O1' | owner / balances := chain | (a) the fill handler; (b) any ERC-721 `Transfer` or ERC-1155 `TransferSingle` log in a tx given to `PUT orders/sync/:chainId/:txHash` | poller / api | ERC-721: `ownerOf` (a reverting `ownerOf` means the token does not exist → zero address); ERC-1155: `balanceOf` of the two addresses of the log. The log's addresses are never stored | `api/v3/asset/asset.service.ts:2142` → `core/dao/asset-dao.ts:722` |
| O1'' | owner := `ownerOf` (zero address when it reverts) at the session's block, listings re-derived | ERC-721 burn log seen by the NFT poller | nft | no longer a write from the log (review 11 U1, S63): read like O1 at or past the poller's head and the stored read block (a re-minted id has an owner again); each listing re-derived through `revalidate` (invalidated only when its maker does not own the token at the block read), with the per-event side budget (deferral) as for any transfer. As found (review 10): the zero address valid for the head and every open listing invalidated without a read | `…event-poller-nft-transfer.service.ts` `applyTransfer`, `core/dao/asset-dao.ts` `syncOwnershipFromChain` |
| O3 | Behind stays Behind | the chain could not be read in A2 | nft | error logged, the checkpoint does not move past the block (`:355`); retried on the next poll | `…event-poller-nft-transfer.service.ts:355`, `:492` |
| O4 | owner / balances := chain for every target an earlier read of the block named (review 4 U19) | a read of a block range (first read, re-read after the second read differed, retry after a crash) | nft | the targets `(contract, token, from, to)` a read names are stored in `poller_range_target` before the read is applied and kept until the block is final; each read of a block syncs all of them, without the Redis de-dup. So a holder / token named only by a transfer that a reorg inside the confirmation window removed is read from the chain again (as found it kept the vanished transfer's balance). Not covered: reorgs deeper than the window (decision 11) | `…event-poller-nft-transfer.service.ts` `_evmPoll`, `confirmFinality`; `core/dao/event-poller.dao.ts` `rangeTargets`; `PollerProgress!S10` |
| O5 | owner row replaced, never added (ERC-721) | every ERC-721 owner write: A1 range sync (block of its multicall, `tryBlockAndAggregate`), A2 / O1 / O1' (block of the pinned `ownerOf` read; a burn too: the session's head), A3 asset import, wallet refresh, contract import (block unknown) | all | one statement under the one-row index; replaces only when the read block is ≥ the stored `owner_read_block` (unknown stored = oldest; unknown incoming replaces only unknown). Review 9 S3, S58 | `core/dao/asset-dao.ts` `replaceErc721Owner`; `specs/AssetOwnership.tla` |
| A5 | → Collection suspended | `syncAssetOnChain`: ten failures within an hour | whoever called | **never for whitelisted contracts** (`core/dao/asset-dao.ts:104`) | `core/dao/asset-dao.ts:104` |
| A6 | suspended → normal | Redis TTL (24 h) | — | — | — |

## 4. Questions 13–17

Answered as worker defaults in `decisions.md` (not confirmed by the product
owner): 13 owner only from chain; 14 the range checkpoint does not pass a failed
token; 15 whitelisted collections are never suspended; 16 on-demand import only
for whitelisted contracts; 17 a complete ERC-1155 holder list is not required
(documented limitation).

### Scoped ERC-721 projects

An optional whitelist suffix `@first-last` confines a shared contract to one
inclusive token interval. Startup seeds must lie inside it. A transfer outside
the interval has no local asset transition and does not hold up the cursor.
In-scope events use the existing retry and ownership rules. See
`specs/CollectionScope.tla` for project isolation and cursor progress.

### ERC-1155 holder observations

O1 and O1' read the quantity and its block together. Writes serialize per
(asset, holder). A newer observation supersedes an older or unversioned
one, including when zero deletes the visible holder row. A separate block
record survives that deletion. Equal-height observations may replace each
other. Model `specs/HolderBalance.tla`.

### Curated range scheduling

The curated preset partitions each configured range into independent runs of
up to 50 IDs, rotating across projects. Each runs the existing range transition
under its own renewable lock. P14 still applies to every chunk. A failed ID
stops that chunk's import checkpoint. A separate scan marker records that the
chunk was visited and never permits skipping a retry. A restart or later pass
resumes incomplete chunks. Owner ordering, event finalization and the transfer
checkpoint are unchanged.

The curated poller reuses the multicall owner and optional URI for a
range token. Remote artwork is optional. A token with a confirmed owner and
unavailable metadata is indexed by ID. A metadata failure never blanks
existing metadata. The ownership write still uses the original read block.
When the stored owner agrees, A1 still applies O5 so a newer read advances
the block even if an earlier import recorded the same owner at unknown age.
A different stored owner requires a fresh ownership and listing sync.
A1 names the multicall block as the minimum for that sync when available.
A lagging RPC read fails the batch before its checkpoint can advance.
The stored owner block and observed progress still apply (ReadSession).

Only transfer and Seaport checkpoints name observed chain blocks (S31).
Both NFT_RangeSync and NFT_Scanned are excluded from observedBlock. Scan
markers use zero for the numeric field, with the range in the row name.

The curated range transition never dereferences the URI. Background ownership
updates remain independent of metadata. Only the existing rate-limited
single-asset refresh endpoint requests fresh metadata for the curated preset.
