--------------------------- MODULE AssetOwnership ---------------------------
(***************************************************************************)
(* The owner row of ONE ERC-721 token in asset_as_eth_account and its       *)
(* writers (review 9 S3; review 10 T1 / T3):                                *)
(*                                                                         *)
(*   poll   the transfer poller / every ownership sync                     *)
(*          (core/dao/asset-dao.ts syncOwnershipFromChain ->               *)
(*          replaceErc721Owner): reads ownerOf at or past the head it read *)
(*          the event's logs up to, then writes the row                    *)
(*   range  the whitelist range sync (event-poller-nft-transfer.service.ts *)
(*          runBatchSync): reads ownerOf by multicall, then, when the      *)
(*          token has no owner row, inserts one (a reverting ownerOf - a   *)
(*          burned token - is skipped)                                     *)
(*   sync   review 10 T1: syncOwnershipFromChain WITHOUT the poller's head *)
(*          (PUT asset sync, the asset import of a transfer, the range     *)
(*          sync's "row disagrees" path, operator resync): reads at the    *)
(*          latest observed block.  For a contract the poller does not     *)
(*          watch it is the ONLY chain writer.                             *)
(*   prov   review 10 T3: the provider-based wallet refresh (PUT           *)
(*          assets/fetch with a third-party NFT API) of wallet `First`:    *)
(*          records the ids of the wallet's owner rows at its start,       *)
(*          writes the owner the provider lists (unknown age: no read      *)
(*          block) and at its end deletes the recorded rows the provider   *)
(*          did not list.  An UNKNOWN-AGE writer.                          *)
(*                                                                         *)
(* The chain: `own[k]` the owner at block k on the current branch ("z" =  *)
(* the zero address: burned, ownerOf reverts), its head `chainBlock`.  A   *)
(* shallow reorg (`Reorg`) lowers the head below blocks that were read;    *)
(* the branch is then mined again with the same blocks (`Remine`) or with  *)
(* other ones (a transfer / burn / empty block at another height), so a    *)
(* stored owner_read_block can be ABOVE the head a writer reads at and its *)
(* owner be one of an orphaned branch.                                     *)
(*                                                                         *)
(* Guards (AsFound):                                                       *)
(*   "ownerOneRow"    as found: find-then-create by each writer; two       *)
(*                    writers that both found no row each inserted one.    *)
(*                    Now at most one row (partial unique index) and one   *)
(*                    upsert statement per write.                          *)
(*   "ownerNewerRead" as found the last writer won.  Now a write carries   *)
(*                    the block its owner was read at (owner_read_block)   *)
(*                    and replaces the row only when that block is at      *)
(*                    least the stored one; unknown age replaces only      *)
(*                    unknown age.                                         *)
(*   "revertBlock"    (T1) as found a reverting ownerOf (a burned token)   *)
(*                    was returned with block 0, and a sync without the    *)
(*                    poller's head wrote it with block 0: discarded        *)
(*                    against any stored chain read - the burn was never   *)
(*                    recorded by that path.  Now a revert is valid for    *)
(*                    the session's head block (never 0).                  *)
(*   "readAtStored"   (T1, reorg) as found a writer read at its own        *)
(*                    required block only; after a shallow reorg the       *)
(*                    stored owner_read_block was above that head, the     *)
(*                    write was discarded, and the poller still marked the *)
(*                    event done (Redis de-dup key): the burn (or a        *)
(*                    transfer) was dropped for good.  Now every chain-    *)
(*                    read write reads at or past the STORED read block    *)
(*                    too (`openReadSession` floor): a node below it is    *)
(*                    "behind" (transient, the event is retried, no de-dup *)
(*                    key) until the chain is mined past it again; the     *)
(*                    read made there is the newest truth and wins.  A     *)
(*                    write that still loses did so to a newer chain read  *)
(*                    made meanwhile (superseded, not dropped).            *)
(*   "provDeleteGuard" (T3) as found the wallet refresh deleted the row    *)
(*                    ids it recorded at its start, whatever happened to   *)
(*                    the rows since: the poller may have rewritten that   *)
(*                    row in place to the new owner with a chain read      *)
(*                    block, or a lagging provider did not list a token    *)
(*                    the chain says the wallet owns.  Now the delete is   *)
(*                    conditional: the row still names that wallet and its *)
(*                    owner is of unknown age.                             *)
(*   "burnRead"       (review 11 U1) as found a burn log the poller read   *)
(*                    itself was "trusted": the zero address written as    *)
(*                    valid for the head it read the logs up to (although  *)
(*                    the log proves only the burn's own block) and EVERY  *)
(*                    open listing of the token invalidated, with no chain *)
(*                    read.  A contract that re-mints burned ids (bridge,  *)
(*                    wrapper): burned, re-minted to b, b lists, then the  *)
(*                    burn log is applied late -> b's valid listing closed *)
(*                    for good (and on the equal-height tie Z overwrote b).*)
(*                    Now a burn log is applied like any transfer: ownerOf *)
(*                    read at or past the head and the stored read block;  *)
(*                    the listings re-derived from the chain (invalidated  *)
(*                    only when the maker does not own the token there).   *)
(*                                                                         *)
(* Review 11 U1 also models one re-mint of the burned token (`Mint`, the   *)
(* contract re-issues the id) and one listing (`List`, created when its    *)
(* maker owns the token at the head: the creation-time chain checks).      *)
(* The burn log and the mint log may both be unapplied; the poller applies *)
(* them in either order (log order, or the burn retried / requeued after   *)
(* the mint).                                                              *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS
  Owners,          \* e.g. {"a", "b"} (the zero address "z" is not one)
  First,           \* the owner the token is minted to; the refreshed wallet
  TransferBudget,  \* transfers on chain (environment)
  BurnBudget,      \* burns on chain (0 or 1)
  EmptyBudget,     \* blocks without a transfer of this token
  ReorgBudget,     \* shallow reorgs (the head drops by 1 or 2)
  SyncBudget,      \* ownership syncs without the poller's head (T1)
  ProvBudget,      \* provider wallet refreshes of `First` (T3)
  MintBudget,      \* re-mints of the burned token (U1; 0 or 1)
  ListBudget,      \* listings created (U1; 0 or 1)
  MaxBlock,        \* highest block (finite model)
  AsFound          \* subset of {"ownerOneRow", "ownerNewerRead", "revertBlock",
                   \*            "readAtStored", "provDeleteGuard", "burnRead"}

Z == "z"           \* the zero address: no owner (burned)
U == 99            \* unknown read block (NULL owner_read_block; never a block of the model)

VARIABLES
  own, chainBlock, \* own[k]: ownerOf at block k of the branch (Z: reverts); the head
  top,             \* the highest block ever mined (re-mined after a reorg)
  rows,            \* the owner rows: a set of [o |-> owner, b |-> read block or U]
  pending,         \* a transfer / burn the poller has not applied yet
  pendBurn,        \* ... and it is a burn (trusted: the poller read the log)
  parked,          \* an event of the token was parked (unique violation)
  ppc, pOwner, pBlock, pSawNone, pHead,  \* the poller's sync in flight
  rpc, rOwner, rBlock, rSawNone,  \* the range sync's token in flight
  spc, sOwner, sBlock, sHead,     \* an ownership sync without the poller's head
  vpc, vOld, vKept,               \* the provider wallet refresh in flight
  recheck, lastEv, \* a re-read of the token is due (reorg); block of its last event
  lost,            \* ghost: a chain read was discarded against an OLDER stored read
  chainDel,        \* ghost: an unknown-age writer deleted a chain-read row
  bud,
  pendMint,        \* U1: a re-mint log after an unapplied burn log, not applied yet
  pBurn,           \* U1: the poller's sync in flight applies the burn log
  lst, lMaker,     \* U1: the listing ("none" / "active" / "inval") and its maker
  badInval         \* U1 ghost: a listing invalidated while its maker owns the token at the head

uVars == <<pendMint, lst, lMaker, badInval>>
vars == <<own, chainBlock, top, rows, pending, pendBurn, parked, ppc, pOwner, pBlock, pSawNone, pHead,
          rpc, rOwner, rBlock, rSawNone, spc, sOwner, sBlock, sHead, vpc, vOld, vKept, lost, chainDel, bud, recheck, lastEv,
          pendMint, pBurn, lst, lMaker, badInval>>
pVars == <<ppc, pOwner, pBlock, pSawNone, pHead, pBurn>>
rVars == <<rpc, rOwner, rBlock, rSawNone>>
sVars == <<spc, sOwner, sBlock, sHead>>
vVars == <<vpc, vOld, vKept>>
chain == <<own, chainBlock, top, recheck, lastEv>>
chainOwner == own[chainBlock]
Fix(f) == f \notin AsFound
Row(o, b) == [o |-> o, b |-> b]
Max(a, b) == IF a > b THEN a ELSE b

Init ==
  /\ own = [k \in 0..MaxBlock |-> First] /\ chainBlock = 0 /\ top = 0
  /\ rows = {}                 \* a fresh mint: not imported yet
  /\ pending = TRUE            \* the mint's Transfer log
  /\ pendBurn = FALSE
  /\ parked = FALSE
  /\ ppc = "idle" /\ pOwner = First /\ pBlock = 0 /\ pSawNone = FALSE /\ pHead = 0
  /\ rpc = "idle" /\ rOwner = First /\ rBlock = 0 /\ rSawNone = FALSE
  /\ spc = "idle" /\ sOwner = First /\ sBlock = 0 /\ sHead = 0
  /\ vpc = "idle" /\ vOld = FALSE /\ vKept = FALSE
  /\ lost = FALSE /\ chainDel = FALSE
  /\ recheck = FALSE /\ lastEv = 0
  /\ bud = [transfer |-> TransferBudget, burn |-> BurnBudget, empty |-> EmptyBudget,
            reorg |-> ReorgBudget, sync |-> SyncBudget, prov |-> ProvBudget,
            mint |-> MintBudget, list |-> ListBudget]
  /\ pendMint = FALSE /\ pBurn = FALSE
  /\ lst = "none" /\ lMaker = First /\ badInval = FALSE

\* the highest chain read block stored (0: none, or only an unknown one)
StoredKnown == IF \E r \in rows : r.b # U
               THEN (CHOOSE r \in rows : r.b # U).b ELSE 0

\* a write of read block b replaces the stored row r
Newer(b, s) == IF b = U THEN s = U ELSE (s = U \/ b >= s)
Wins(b) == rows = {} \/ ~Fix("ownerNewerRead") \/ \A r \in rows : Newer(b, r.b)

\* the fix: one statement, under the at-most-one-row index; replaces the row
\* only with an owner read at a block at least as new as the stored one
Upsert(o, b) == IF Wins(b) THEN {Row(o, b)} ELSE rows

\* T1 ghost: a chain read of owner o made at head h written with block b
\* was discarded although the stored owner differs and was read EARLIER
Lost(o, b, h) ==
  lost \/ (~Wins(b) /\ \E r \in rows : r.o # o /\ r.b # U /\ r.b < h)

\* ---- the environment: the chain -----------------------------------------
Transfer(o) ==
  /\ bud.transfer > 0 /\ o # chainOwner /\ chainOwner # Z /\ chainBlock < MaxBlock
  /\ bud' = [bud EXCEPT !.transfer = @ - 1]
  /\ own' = [k \in 0..MaxBlock |-> IF k > chainBlock THEN o ELSE own[k]]
  /\ chainBlock' = chainBlock + 1 /\ top' = Max(top, chainBlock + 1)
  /\ pending' = TRUE /\ pendBurn' = FALSE /\ lastEv' = chainBlock + 1
  /\ pendMint' = FALSE /\ UNCHANGED <<lst, lMaker, badInval>>
  /\ UNCHANGED <<rows, parked, lost, chainDel, recheck>> /\ UNCHANGED <<pVars, rVars, sVars, vVars>>

\* T1: the token is burned (ownerOf reverts from now on); the poller reads
\* the burn log itself
Burn ==
  /\ bud.burn > 0 /\ chainOwner # Z /\ chainBlock < MaxBlock
  /\ bud' = [bud EXCEPT !.burn = @ - 1]
  /\ own' = [k \in 0..MaxBlock |-> IF k > chainBlock THEN Z ELSE own[k]]
  /\ chainBlock' = chainBlock + 1 /\ top' = Max(top, chainBlock + 1)
  /\ pending' = TRUE /\ pendBurn' = TRUE /\ lastEv' = chainBlock + 1
  /\ UNCHANGED uVars
  /\ UNCHANGED <<rows, parked, lost, chainDel, recheck>> /\ UNCHANGED <<pVars, rVars, sVars, vVars>>

\* U1: the contract re-issues the burned id to o (a bridge, a wrapper).  When
\* the burn log is not applied yet, both logs are pending (`pendMint`).
Mint(o) ==
  /\ bud.mint > 0 /\ chainOwner = Z /\ chainBlock < MaxBlock
  /\ bud' = [bud EXCEPT !.mint = @ - 1]
  /\ own' = [k \in 0..MaxBlock |-> IF k > chainBlock THEN o ELSE own[k]]
  /\ chainBlock' = chainBlock + 1 /\ top' = Max(top, chainBlock + 1)
  /\ pending' = TRUE /\ pendMint' = (pending /\ pendBurn) /\ lastEv' = chainBlock + 1
  /\ UNCHANGED <<rows, pendBurn, parked, lost, chainDel, recheck, lst, lMaker, badInval>>
  /\ UNCHANGED <<pVars, rVars, sVars, vVars>>

\* U1: o lists the token; POST orders checks on chain that o owns it at the head
List(o) ==
  /\ bud.list > 0 /\ lst = "none" /\ chainOwner = o
  /\ bud' = [bud EXCEPT !.list = @ - 1]
  /\ lst' = "active" /\ lMaker' = o
  /\ UNCHANGED <<chain, rows, pending, pendBurn, parked, lost, chainDel, pendMint, badInval>>
  /\ UNCHANGED <<pVars, rVars, sVars, vVars>>

\* a block without a transfer of this token (after a reorg: another branch)
Empty ==
  /\ bud.empty > 0 /\ chainBlock < MaxBlock
  /\ bud' = [bud EXCEPT !.empty = @ - 1]
  /\ own' = [k \in 0..MaxBlock |-> IF k > chainBlock THEN own[chainBlock] ELSE own[k]]
  /\ chainBlock' = chainBlock + 1 /\ top' = Max(top, chainBlock + 1)
  /\ UNCHANGED <<rows, pending, pendBurn, parked, lost, chainDel, recheck, lastEv>>
  /\ UNCHANGED uVars /\ UNCHANGED <<pVars, rVars, sVars, vVars>>

\* a shallow reorg: the head drops by 1 or 2.  Assumption (see
\* verification/backlog.md, "equal-height read of an orphaned block"): no
\* chain read is IN FLIGHT across a reorg that orphans its block - an owner
\* read and written from an orphaned block lands before the reorg.  The
\* stored block does not carry the block hash, so a read of an orphaned
\* block written AFTER a read of the canonical block of the same height
\* would win the tie; stored reads of orphaned blocks (the T1 reorg case)
\* are in the model.
\* A reorg that takes away the block of an event of the token makes the
\* poller sync the token again once the range is re-read (review 4 U19:
\* the targets of a vanished log are re-read; PollerProgress
\* "resyncFirstRead"): `recheck`.
InFlight == (IF ppc = "write" THEN {pBlock} ELSE {})
            \cup (IF spc = "write" THEN {sHead} ELSE {})
            \cup (IF rpc = "write" THEN {rBlock} ELSE {})
Reorg ==
  /\ bud.reorg > 0
  /\ \E d \in {1, 2} : /\ d <= chainBlock /\ chainBlock' = chainBlock - d
                       /\ \A k \in InFlight : k <= chainBlock - d
                       /\ recheck' = (recheck \/ lastEv > chainBlock - d)
  /\ bud' = [bud EXCEPT !.reorg = @ - 1]
  /\ UNCHANGED <<own, top, rows, pending, pendBurn, parked, lost, chainDel, lastEv>>
  /\ UNCHANGED uVars /\ UNCHANGED <<pVars, rVars, sVars, vVars>>

\* the re-read of the range: the token is synced again (a plain read)
Recheck ==
  /\ recheck /\ chainBlock = top /\ ppc = "idle"
  /\ recheck' = FALSE /\ pending' = TRUE /\ pendBurn' = (pendBurn /\ chainOwner = Z)
  /\ pendMint' = (pendMint /\ pendBurn') /\ UNCHANGED <<lst, lMaker, badInval>>
  /\ UNCHANGED <<own, chainBlock, top, rows, parked, lost, chainDel, bud, lastEv>>
  /\ UNCHANGED <<pVars, rVars, sVars, vVars>>

\* after a reorg the chain is mined up to where it was again, the same
\* blocks (system: the chain makes progress)
Remine ==
  /\ chainBlock < top
  /\ chainBlock' = chainBlock + 1
  /\ UNCHANGED <<own, top, rows, pending, pendBurn, parked, lost, chainDel, bud, recheck, lastEv>>
  /\ UNCHANGED uVars /\ UNCHANGED <<pVars, rVars, sVars, vVars>>

\* ---- the poller (one sync per pending event) -----------------------------
\* It read the logs up to the head (pHead).  Every event, a burn too (now,
\* "burnRead"), is applied by reading the owner from a node at or past both
\* the head and the stored read block ("wait" = node behind: the event is
\* retried, no de-dup key).  As found a burn it read itself was trusted:
\* owner Z, valid for that head (review 10: when no newer read is stored).
\* U1: with a burn log and a later mint log both unapplied, either is
\* applied first (log order, or the burn retried / requeued after the mint).
PollRead ==
  /\ ppc = "idle" /\ pending
  \* the poller reads the logs of the branch it sees: a burn log that a reorg
  \* took away is read again once the branch is mined again; one the new
  \* branch does not have is no burn (a plain read of the owner)
  /\ pendBurn => (chainOwner = Z \/ chainBlock = top)
  /\ \E burnNow \in (IF pendMint THEN BOOLEAN ELSE {pendBurn}) :
       /\ pBurn' = burnNow
       /\ IF pendMint
          THEN pending' = TRUE /\ pendMint' = FALSE /\ pendBurn' = ~burnNow
          ELSE pending' = FALSE /\ UNCHANGED <<pendBurn, pendMint>>
       /\ pHead' = chainBlock
       \* as found: the burn log on this branch (the token is still burned, or
       \* re-minted after it) is trusted, no read
       /\ IF /\ burnNow /\ ~Fix("burnRead") /\ (chainOwner = Z \/ bud.mint < MintBudget)
             /\ (~Fix("readAtStored") \/ StoredKnown <= chainBlock)
          THEN ppc' = "write" /\ pOwner' = Z /\ pBlock' = chainBlock
          ELSE IF Fix("readAtStored") /\ StoredKnown > chainBlock
          THEN ppc' = "wait" /\ pBlock' = StoredKnown /\ UNCHANGED pOwner
          ELSE ppc' = "write" /\ pOwner' = chainOwner /\ pBlock' = chainBlock
  /\ UNCHANGED <<chain, rows, parked, pSawNone, lost, chainDel, bud, lst, lMaker, badInval>>
  /\ UNCHANGED <<rVars, sVars, vVars>>

\* the retried read: a node at or past the stored read block
PollWait ==
  /\ ppc = "wait" /\ chainBlock >= pBlock
  /\ ppc' = "write" /\ pOwner' = chainOwner /\ pBlock' = chainBlock /\ pHead' = chainBlock
  /\ UNCHANGED <<chain, rows, pending, pendBurn, parked, pSawNone, lost, chainDel, bud, pBurn>>
  /\ UNCHANGED uVars
  /\ UNCHANGED <<rVars, sVars, vVars>>

\* U1: the listings of the token after an owner write.  Now: re-derived
\* from the chain (revalidate: a read at or past the head; invalidated only
\* when the maker does not own the token there).  As found an owner of Z
\* closed every open listing without a read (invalidateListingsOfAsset).
Rederive == IF lst = "active" /\ chainOwner # lMaker THEN "inval" ELSE lst
ListingsAfter(o) == IF o = Z /\ ~Fix("burnRead")
                    THEN (IF lst = "active" THEN "inval" ELSE lst)
                    ELSE Rederive
BadInval(new) == badInval \/ (lst = "active" /\ new = "inval" /\ chainOwner = lMaker)

\* now: one upsert, then the listings
PollUpsert ==
  /\ Fix("ownerOneRow") /\ ppc = "write"
  /\ rows' = Upsert(pOwner, pBlock)
  /\ lost' = Lost(pOwner, pBlock, pHead)
  /\ lst' = ListingsAfter(pOwner) /\ badInval' = BadInval(ListingsAfter(pOwner))
  /\ ppc' = "idle"
  /\ UNCHANGED <<pendMint, lMaker, pBurn>>
  /\ UNCHANGED <<chain, pending, pendBurn, parked, pOwner, pBlock, pSawNone, pHead, chainDel, bud>>
  /\ UNCHANGED <<rVars, sVars, vVars>>

\* as found: findOne({assetId}) ...
PollCheck ==
  /\ ~Fix("ownerOneRow") /\ ppc = "write"
  /\ ppc' = "act" /\ pSawNone' = (rows = {})
  /\ UNCHANGED <<chain, rows, pending, pendBurn, parked, pOwner, pBlock, pHead, lost, chainDel, bud, pBurn>>
  /\ UNCHANGED uVars
  /\ UNCHANGED <<rVars, sVars, vVars>>

\* ... then create, or update the row it found (owner_address := the new
\* one: a unique violation when another row already has that owner -> the
\* event fails every time and is parked)
PollAct ==
  /\ ppc = "act"
  /\ ppc' = "idle"
  /\ IF pSawNone \/ rows = {}
     THEN IF \E s \in rows : s.o = pOwner
          THEN parked' = TRUE /\ UNCHANGED rows
          ELSE rows' = rows \cup {Row(pOwner, pBlock)} /\ UNCHANGED parked
     ELSE \E r \in rows :
            IF r.o # pOwner /\ (\E s \in rows : s.o = pOwner)
            THEN parked' = TRUE /\ UNCHANGED rows
            ELSE rows' = (rows \ {r}) \cup {Row(pOwner, pBlock)} /\ UNCHANGED parked
  /\ UNCHANGED <<chain, pending, pendBurn, pOwner, pBlock, pSawNone, pHead, lost, chainDel, bud, pBurn>>
  /\ UNCHANGED uVars /\ UNCHANGED <<rVars, sVars, vVars>>

\* ---- the range sync (once for the token) ---------------------------------
RangeRead ==
  /\ rpc = "idle"
  /\ rpc' = "write" /\ rOwner' = chainOwner /\ rBlock' = chainBlock
  /\ UNCHANGED <<chain, rows, pending, pendBurn, parked, rSawNone, lost, chainDel, bud>>
  /\ UNCHANGED uVars /\ UNCHANGED <<pVars, sVars, vVars>>

\* (a reverting ownerOf - a burned token - writes nothing)
\* Curated identity is determined by ownerOf. A missing URI does not
\* change rOwner or disable RangeUpsert.
\* Upsert advances an older or unknown observation even when the owner
\* agrees. Skipping equal owners would leave a provider write eligible.
RangeUpsert ==
  /\ Fix("ownerOneRow") /\ rpc = "write"
  /\ rows' = IF rOwner = Z THEN rows ELSE Upsert(rOwner, rBlock)
  /\ lost' = IF rOwner = Z THEN lost ELSE Lost(rOwner, rBlock, rBlock)
  /\ rpc' = "done"
  /\ UNCHANGED <<chain, pending, pendBurn, parked, rOwner, rBlock, rSawNone, chainDel, bud>>
  /\ UNCHANGED uVars /\ UNCHANGED <<pVars, sVars, vVars>>

\* as found: findOne(asset) ...
RangeCheck ==
  /\ ~Fix("ownerOneRow") /\ rpc = "write"
  /\ rpc' = "act" /\ rSawNone' = (rows = {})
  /\ UNCHANGED <<chain, rows, pending, pendBurn, parked, rOwner, rBlock, lost, chainDel, bud>>
  /\ UNCHANGED uVars /\ UNCHANGED <<pVars, sVars, vVars>>

\* ... none: insert (a unique violation on the same owner is logged, the
\* token retried later: nothing written); a row whose owner differs: the
\* ownership sync runs (as a pending poll sync)
RangeAct ==
  /\ rpc = "act"
  /\ rpc' = "done"
  /\ IF rSawNone
     THEN /\ rows' = IF rOwner = Z \/ \E s \in rows : s.o = rOwner THEN rows ELSE rows \cup {Row(rOwner, rBlock)}
          /\ UNCHANGED <<pending, pendBurn>>
     ELSE /\ pending' = (pending \/ \E r \in rows : r.o # rOwner)
          /\ UNCHANGED <<rows, pendBurn>>
  /\ UNCHANGED <<chain, parked, rOwner, rBlock, rSawNone, lost, chainDel, bud>>
  /\ UNCHANGED uVars /\ UNCHANGED <<pVars, sVars, vVars>>

\* ---- T1: an ownership sync without the poller's head (environment: a ----
\* user's refresh, an import, an operator) --------------------------------
\* As found a reverting ownerOf was returned with block 0 ("revertBlock").
SyncStart ==
  /\ Fix("ownerOneRow") /\ spc = "idle" /\ bud.sync > 0
  /\ bud' = [bud EXCEPT !.sync = @ - 1]
  /\ IF Fix("readAtStored") /\ StoredKnown > chainBlock
     THEN spc' = "wait" /\ sBlock' = StoredKnown /\ UNCHANGED <<sOwner, sHead>>
     ELSE /\ spc' = "write" /\ sOwner' = chainOwner /\ sHead' = chainBlock
          /\ sBlock' = IF chainOwner = Z /\ ~Fix("revertBlock") THEN 0 ELSE chainBlock
  /\ UNCHANGED <<chain, rows, pending, pendBurn, parked, lost, chainDel>>
  /\ UNCHANGED uVars /\ UNCHANGED <<pVars, rVars, vVars>>

SyncWait ==
  /\ spc = "wait" /\ chainBlock >= sBlock
  /\ spc' = "write" /\ sOwner' = chainOwner /\ sHead' = chainBlock
  /\ sBlock' = IF chainOwner = Z /\ ~Fix("revertBlock") THEN 0 ELSE chainBlock
  /\ UNCHANGED <<chain, rows, pending, pendBurn, parked, lost, chainDel, bud>>
  /\ UNCHANGED uVars /\ UNCHANGED <<pVars, rVars, vVars>>

SyncUpsert ==
  /\ spc = "write"
  /\ rows' = Upsert(sOwner, sBlock)
  /\ lost' = Lost(sOwner, sBlock, sHead)
  /\ spc' = "idle"
  /\ UNCHANGED <<chain, pending, pendBurn, parked, sOwner, sBlock, sHead, chainDel, bud>>
  /\ UNCHANGED uVars /\ UNCHANGED <<pVars, rVars, vVars>>

\* ---- T3: the provider wallet refresh of `First` (environment starts it) --
\* records whether the wallet has an owner row (its id) ...
ProvStart ==
  /\ Fix("ownerOneRow") /\ vpc = "idle" /\ bud.prov > 0
  /\ bud' = [bud EXCEPT !.prov = @ - 1]
  /\ vpc' = "list" /\ vOld' = (\E r \in rows : r.o = First) /\ vKept' = FALSE
  /\ UNCHANGED <<chain, rows, pending, pendBurn, parked, lost, chainDel>>
  /\ UNCHANGED uVars /\ UNCHANGED <<pVars, rVars, sVars>>

\* ... the provider (any age: it may lag the chain) lists the token for the
\* wallet or not; listed: an unknown-age upsert, the row's id is kept ...
ProvList ==
  /\ vpc = "list"
  /\ \E listed \in BOOLEAN :
       IF listed
       THEN /\ rows' = Upsert(First, U)
            /\ vKept' = TRUE
       ELSE /\ UNCHANGED <<rows, vKept>>
  /\ vpc' = "end"
  /\ UNCHANGED <<chain, pending, pendBurn, parked, vOld, lost, chainDel, bud>>
  /\ UNCHANGED uVars /\ UNCHANGED <<pVars, rVars, sVars>>

\* ... and the recorded id not kept is deleted.  As found by id, whatever the
\* row holds now; now only if it still names the wallet with an unknown-age
\* owner (an unknown-age absence never deletes a chain-read fact).
ProvEnd ==
  /\ vpc = "end"
  /\ LET doomed == IF ~(vOld /\ ~vKept) THEN {}
                   ELSE IF Fix("provDeleteGuard")
                   THEN {r \in rows : r.o = First /\ r.b = U}
                   ELSE rows
     IN /\ rows' = rows \ doomed
        /\ chainDel' = (chainDel \/ \E r \in doomed : r.b # U)
  /\ vpc' = "done"
  /\ UNCHANGED <<chain, pending, pendBurn, parked, vOld, vKept, lost, bud>>
  /\ UNCHANGED uVars /\ UNCHANGED <<pVars, rVars, sVars>>

Done == ppc = "idle" /\ ~pending /\ ~recheck /\ rpc = "done" /\ spc = "idle" /\ vpc \in {"idle", "done"}
        /\ chainBlock = top /\ UNCHANGED vars

Sys == PollRead \/ PollWait \/ PollUpsert \/ PollCheck \/ PollAct \/ RangeRead \/ RangeUpsert
       \/ RangeCheck \/ RangeAct \/ SyncWait \/ SyncUpsert \/ ProvList \/ ProvEnd \/ Remine \/ Recheck
Env == (\E o \in Owners : Transfer(o)) \/ Burn \/ Empty \/ Reorg \/ SyncStart \/ ProvStart
       \/ (\E o \in Owners : Mint(o)) \/ (\E o \in Owners : List(o))
Next == Sys \/ Env \/ Done

Spec == Init /\ [][Next]_vars
FairSpec == Spec /\ WF_vars(Sys)

-----------------------------------------------------------------------------
TypeOK ==
  /\ own \in [0..MaxBlock -> Owners \cup {Z}] /\ chainBlock \in 0..MaxBlock /\ top \in 0..MaxBlock
  /\ chainBlock <= top
  /\ rows \subseteq [o : Owners \cup {Z}, b : (0..MaxBlock) \cup {U}]
  /\ pending \in BOOLEAN /\ pendBurn \in BOOLEAN /\ parked \in BOOLEAN
  /\ ppc \in {"idle", "wait", "write", "act"} /\ rpc \in {"idle", "write", "act", "done"}
  /\ spc \in {"idle", "wait", "write"} /\ vpc \in {"idle", "list", "end", "done"}
  /\ lost \in BOOLEAN /\ chainDel \in BOOLEAN
  /\ pendMint \in BOOLEAN /\ pBurn \in BOOLEAN /\ (pendMint => pendBurn /\ pending)
  /\ lst \in {"none", "active", "inval"} /\ lMaker \in Owners /\ badInval \in BOOLEAN

\* O5 (S58): at most one owner row for an ERC-721 token, at every moment
O5_OneOwnerRow == Cardinality(rows) <= 1

\* O6: an ownership event is never parked because of the stored rows
O6_NoParkedOwnerEvent == ~parked

\* O8 (review 10 T1, S61): a chain read is never discarded in favour of an
\* OLDER stored chain read of another owner (a write carries the block it
\* is valid for - a revert too - never 0)
O8_NoReadLostToOlder == ~lost

\* O9 (review 10 T3, S61): an unknown-age writer never deletes a row whose
\* owner was read from chain
O9_NoChainRowDeletedByUnknown == ~chainDel

\* O10 (review 11 U1, S63): a listing whose maker owns the token at the head
\* is never invalidated by the application of a transfer or burn event (the
\* listing's other conditions are not modelled: they always hold here)
O10_ValidListingNotClosedByEvent == ~badInval

\* O7 (liveness): once the writers are done, the stored owner is the chain's
L_OwnerConverges == <>[](rows # {} /\ \A r \in rows : r.o = chainOwner)

\* review 10 T1 (liveness): after a burn is processed, the stored owner is
\* eventually the zero address (or there is no owner row) for good
L_BurnConverges == <>[](chainOwner = Z => \A r \in rows : r.o = Z)

\* review 11 U1 (liveness): an open listing ends up open only while its maker
\* owns the token (a plain burn invalidates the former owner's listing)
L_ListingFollowsOwner == <>[](lst = "active" => chainOwner = lMaker)

=============================================================================
