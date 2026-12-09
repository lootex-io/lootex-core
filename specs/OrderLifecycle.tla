--------------------------- MODULE OrderLifecycle ---------------------------
(***************************************************************************)
(* Order lifecycle of the marketplace order book, modelled from the code   *)
(* (apps/server).  One NFT (ERC-721 when Amount = 1, one ERC-1155 token id *)
(* with Amount units when Amount > 1), up to two listings on it, and every *)
(* process that writes order rows:                                         *)
(*                                                                         *)
(*   poller   Seaport event-poller          (event-poller.service.ts)      *)
(*   client   PUT orders/sync/:chain/:tx    (OrderService)                 *)
(*   sync     GET orders/sync  (by hash)    (OrderStateService.revalidate) *)
(*   disable  PUT orders/disable            (OrderStateService.disable)    *)
(*   sweep    expired-order cron            (OrderStateService.expireDue)  *)
(*   cron     _checkExtraOrder + Bull job   (order.sync.service.ts)        *)
(*   nft      NFT transfer poller           (event-poller-nft-transfer)    *)
(*   view     asset detail page side effect (AssetService)                 *)
(*                                                                         *)
(* The default (AsFound = {}) is the code AS IT IS NOW.  Each member of    *)
(* AsFound puts one guard back to what the code was on 2026-12-07 17:42,   *)
(* before the findings of verification/tlc-findings.md were fixed; with    *)
(* all of them the model is the one those findings were found on.  The     *)
(* path:line mapping of every action is in specs/README.md.                *)
(***************************************************************************)
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS
  Orders,          \* subset of {"o1", "o2"}
  Amount,          \* 1 = ERC-721; 2 = ERC-1155 listing of two units
  MaxEvents,       \* bound on the on-chain log
  ClientBudget,    \* PUT orders/sync/:chainId/:txHash calls
  SyncBudget,      \* GET orders/sync calls
  FailBudget,      \* RPC / DB errors inside a handler
  CrashBudget,     \* poller process crashes
  ForgeBudget,     \* txs whose logs only LOOK like Seaport events
  DisableBudget,   \* PUT orders/disable calls
  XferBudget,      \* plain NFT transfers outside the marketplace
  ViewBudget,      \* asset detail page views
  Jobs,            \* concurrent best-listing recompute jobs (1 or 2)
  EnableExpiry,    \* BOOLEAN: order end time may pass
  EnableCounter,   \* BOOLEAN: incrementCounter (bulk cancel)
  HasUniqueIndex,  \* BOOLEAN: seaport_order_history unique index exists
  AbsoluteFill,    \* BOOLEAN: filled qty is read from chain (as the code does)
  CreateChecksOwner, \* BOOLEAN: POST orders checks the offerer holds the NFT
  AheadBudget,     \* legacy orders stored with a counter ABOVE the maker's
                   \* on-chain counter (review 5, V1; 0 = none)
  NodeLag,         \* BOOLEAN (review 6 X2): an RPC read may be answered by a
                   \* node one event behind the head (load-balanced endpoint)
  AsFound          \* guards put back to the code as found; {} = the code now

VARIABLES
  \* ---- chain (ground truth) ----
  cBal, cCanc, cFilled, cCounter, timeUp, log,
  cBalPrev,     \* cBal as it was before the last log entry (what a node one
                \* event behind answers; review 6 X2)
  \* ---- database ----
  db, sale, dbOwner, best,
  \* ---- processes ----
  prog, nftProg, nftSynced, h, snap, jobs, dirty,
  \* ---- remaining budgets ----
  bud,
  \* ---- ghosts (exist only to state properties) ----
  terminal, evDone, ownerVer, staleWrite, userDisabled, everUnf

chainV == <<cBal, cCanc, cFilled, cCounter, timeUp, log, cBalPrev>>
dbV    == <<db, sale, dbOwner, best>>
procV  == <<prog, nftProg, nftSynced, h, snap, jobs, dirty>>
ghostV == <<terminal, evDone, ownerVer, staleWrite, userDisabled, everUnf>>
vars   == <<chainV, dbV, procV, bud, ghostV>>

NoOrder == "none"
Addr    == {"A", "B", "C", "X"}
Writers == {"poller", "client"}

Maker(o) == IF o = "o1" THEN "A" ELSE "B"
Taker(o) == IF o = "o1" THEN "B" ELSE "C"
Price(o) == IF o = "o1" THEN 2 ELSE 1        \* o2 is the cheaper listing
Fix(f)   == f \notin AsFound
\* seaport_order.status and its statechart (core/order-state): open (tier 0:
\* active / unfunded), closed (tier 1: expired / disabled / invalidated),
\* final (tier 2: filled / cancelled).  As found there was no such column.
SC       == Fix("statechart")
Min(a, b) == IF a < b THEN a ELSE b
Max(a, b) == IF a > b THEN a ELSE b

Idle   == [st |-> "idle", e |-> 0, o |-> NoOrder]
NoSnap == [o |-> NoOrder, canc |-> FALSE, filled |-> 0, bal |-> 0,
           rc |-> 0, st |-> FALSE, dbExp |-> FALSE, dbAvail |-> 0, tUp |-> FALSE]

-----------------------------------------------------------------------------
(* Chain helpers *)

\* Seaport's counter of maker a: 0, or 1 once a has called incrementCounter
\* (one increment per maker is enough to show every interleaving).  An order
\* carries the counter it was signed with (db[o].ctr); it is valid only while
\* that is still the maker's counter.
CtrOf(ctr, a) == IF a \in ctr THEN 1 ELSE 0

\* Would Seaport still execute (the rest of) order o, signed with counter
\* sctr, for a buyer?
ChainOKc(bal, canc, filled, ctr, tu, o, sctr) ==
  /\ ~canc[o]
  /\ sctr = CtrOf(ctr, Maker(o))
  /\ filled[o] < Amount
  /\ ~tu[o]
  /\ bal[Maker(o)] >= Amount - filled[o]
ChainOK(bal, canc, filled, ctr, tu, o) ==
  ChainOKc(bal, canc, filled, ctr, tu, o, db[o].ctr)

ChainFillable(o) == ChainOK(cBal, cCanc, cFilled, cCounter, timeUp, o)

\* the order's signature is still valid: signed with the maker's counter now
SigOK(d, o) == d[o].ctr = CtrOf(cCounter, Maker(o))

\* ghost: order o was, at some point since it was stored, not executable
EverUnfNext(bal, canc, filled, ctr, tu) ==
  [o \in Orders |->
     everUnf[o] \/ (db[o].ex /\ ~ChainOK(bal, canc, filled, ctr, tu, o))]

cOwner == CHOOSE a \in Addr : cBal[a] >= 1   \* meaningful for Amount = 1

Ev(hh)      == log[hh.e]
EvOrder(hh) == IF hh.e = 0 THEN hh.o ELSE log[hh.e].o
EvTo(hh)    == IF hh.e = 0 THEN "X" ELSE log[hh.e].to

-----------------------------------------------------------------------------
(* Database helpers *)

Active(d)   == {o \in Orders : d[o].ex /\ d[o].fill}
Cheapest(S) == IF S = {} THEN NoOrder
               ELSE CHOOSE o \in S : \A p \in S : Price(o) <= Price(p)
\* AssetExtraDao.refreshBestOrders: the cheapest listing that is active and
\* not past its end time (decision 8).  As found: isFillable only.
BestCalc    == IF Fix("bestAtomic")
               THEN Cheapest({o \in Active(db) : ~timeUp[o]})
               ELSE Cheapest(Active(db))

\* ---- the single writer of an order's state: OrderStateService.transition.
\* With the statechart a state is entered only from the states that allow it
\* (one conditional UPDATE, and a trigger that refuses anything else); as
\* found each of these was an unconditional write of the flags.
Close(r)     == IF SC THEN (IF r.tier = 0 THEN [r EXCEPT !.fill = FALSE, !.tier = 1] ELSE r)
                ELSE [r EXCEPT !.fill = FALSE]
CloseExp(r)  == IF SC THEN (IF r.tier = 0
                            THEN [r EXCEPT !.fill = FALSE, !.exp = TRUE, !.tier = 1] ELSE r)
                ELSE [r EXCEPT !.fill = FALSE, !.exp = TRUE]
Unfund(r)    == IF SC THEN (IF r.tier = 0 THEN [r EXCEPT !.fill = FALSE] ELSE r)
                ELSE [r EXCEPT !.fill = FALSE]
FinalCanc(r) == IF SC THEN (IF r.tier < 2
                            THEN [r EXCEPT !.fill = FALSE, !.canc = TRUE, !.tier = 2] ELSE r)
                ELSE [r EXCEPT !.fill = FALSE, !.canc = TRUE]
FinalFill(r) == IF SC THEN (IF r.tier < 2 THEN [r EXCEPT !.fill = FALSE, !.tier = 2] ELSE r)
                ELSE [r EXCEPT !.fill = FALSE]

\* Review 4 ("counterLag"): `rc` is the maker's counter as the node that
\* answered read it.  Counters only grow and an order is stored only with the
\* counter Seaport has at that moment, so a read counter LOWER than the
\* order's comes from a node that is behind: nothing is decided (a
\* transient error; the read is retried).  Only a HIGHER one voids the
\* order.  As found any mismatch cancelled it, for good.
CounterVoids(r, rc)  == IF Fix("counterLag") THEN rc > r.ctr ELSE rc # r.ctr
CounterBehind(r, rc) == Fix("counterLag") /\ rc < r.ctr

\* Review 5 V1 ("counterAhead"): a read counter lower than the order's is
\* EITHER a node that is behind OR an order stored with a counter Seaport
\* never had (legacy rows: the old code did not check the counter; migration
\* 202612080042 kept such rows open).  `settled`: the read was made at a
\* block whose timestamp is at least the order's creation time plus a
\* margin, i.e. after the counter the order was stored with was current on
\* chain (T1 checks it; counters only grow).  A settled read that is still
\* lower is deterministic: Seaport refuses the order with this counter, the
\* order is invalidated (closed).  As found the order stayed open and every
\* revalidation threw a transient error for ever; the pollers that reach it
\* (a transfer / fill of its token) never got past that block.  An
\* unsettled lower read is still "node behind" (decision 37: retried).
AheadInvalidates(r, rc, settled) ==
  Fix("counterAhead") /\ CounterBehind(r, rc) /\ settled

\* decideOpenState (core/order-state/order-state.ts) applied to row r of
\* order o with the given chain facts.  Only an OPEN order is re-derived:
\* a closed or final one is left alone (decisions 1 and 2).
Decide(r, o, canc, filled, bal, rc, tUp, settled) ==
  IF ~r.ex \/ r.tier > 0 THEN r
  ELSE IF filled = Amount       THEN FinalFill([r EXCEPT !.avail = 0])
  ELSE IF canc \/ CounterVoids(r, rc) THEN FinalCanc(r)
  ELSE IF AheadInvalidates(r, rc, settled) THEN Close(r)   \* invalidated (V1)
  ELSE IF CounterBehind(r, rc)  THEN r                     \* transient: retried
  ELSE IF tUp                   THEN CloseExp(r)
  ELSE IF Amount = 1 /\ bal < 1 THEN Close(r)              \* invalidated
  ELSE [r EXCEPT !.fill  = (bal >= Amount - filled),      \* active / unfunded
                 !.avail = Min(@, Amount - filled)]

\* The counter a node may answer for maker a: the current one, or - a node
\* that is behind (a load-balanced endpoint; revalidate reads without a
\* block) - the one before the last increment.
ReadCounters(a) == {CtrOf(cCounter, a)} \cup (IF CtrOf(cCounter, a) = 1 THEN {0} ELSE {})

\* OrderStateService.revalidate: chain read and write behave as one step (the
\* write is dropped and redone when the row's version moved in between)
\* (the current counter: a read at the head, settled)
Reval(d, o) == Decide(d[o], o, cCanc[o], cFilled[o], cBal[Maker(o)],
                      CtrOf(cCounter, Maker(o)), timeUp[o], TRUE)
RevalAll(d) == [o \in Orders |-> Reval(d, o)]

\* ---- Review 6 X2 ("pinnedReads"): every chain read that decides an
\* order's state names the block it must be valid for.  A node answers at
\* position k of the log: the head (k = Len(log)) or, NodeLag, one event
\* behind (balances cBalPrev).  As found the owner / balance reads of
\* `revalidate` named no block (side re-derivation after a transfer / sale,
\* the re-derivation right after POST orders, GET orders/sync, the asset
\* page, the retries of failed side re-derivations): a node one event behind
\* answered "the seller still owns it" (a sold listing stays offered) or
\* "the buyer does not own it yet" (the buyer's new listing is invalidated
\* for good).  Now a read is made only at a node that has reached the
\* required block; a node behind it is a TransientError (retried, never
\* decided from), i.e. the step waits for a node that has it.
\* The required block of a re-derivation of o: the block of the read the
\* order's current state was derived from (db[o].rb, at least the block of
\* the creation-time read), and what the caller knows: the event's block
\* (pollers, PUT orders/sync, retries) or the latest block the server has
\* observed (read paths: Observed).  (Only owner / balance reads lag in the
\* model; Seaport's own status and the counter are read at the head.)
BalAt(k) == IF k = Len(log) THEN cBal ELSE cBalPrev
ReadPos(min) == {k \in 0..Len(log) :
                   /\ (k = Len(log) \/ (NodeLag /\ k + 1 = Len(log)))
                   /\ (Fix("pinnedReads") => k >= min)}
Need(d, o, ctx) == Max(d[o].rb, ctx)
Observed == Max(prog, nftProg)
RevalRow(r, o, k) ==
  LET n == Decide(r, o, cCanc[o], cFilled[o], BalAt(k)[Maker(o)],
                  CtrOf(cCounter, Maker(o)), timeUp[o], TRUE)
  IN  IF NodeLag /\ n # r THEN [n EXCEPT !.rb = Max(@, k)] ELSE n
\* one read position per order (each order is re-derived on its own)
ReadsFor(d, ctx) == {ks \in [Orders -> 0..Len(log)] :
                       \A o \in Orders : ks[o] \in ReadPos(Need(d, o, ctx))}
RevalAllAt(d, ks) == [o \in Orders |-> RevalRow(d[o], o, ks[o])]

\* An open order whose stored counter is above the maker's counter now.
AheadSet == {o \in Orders : db[o].ex /\ db[o].tier = 0
                             /\ db[o].ctr > CtrOf(cCounter, Maker(o))}
\* As found (V1): re-deriving such an order throws a transient error every
\* time, so whatever re-derives the listings of its token fails with it.
RevalStuck == ~Fix("counterAhead") /\ AheadSet # {}

\* ghost bookkeeping for S1: an order that reached a final state
TermOf(d) == [o \in Orders |->
                IF terminal[o] = "none" /\ d[o].tier = 2
                THEN (IF d[o].canc THEN "cancelled" ELSE "filled")
                ELSE terminal[o]]

\* AS FOUND asset-dao.ts:694 disableErc721ListingsOfFormerOwners(assetId, owner):
\* every fillable LISTING of the asset whose offerer is not `owner`
\* (all orders of this model are listings)
DisableNotOwnedBy(d, a) ==
  [o \in Orders |-> IF d[o].fill /\ Maker(o) # a THEN Close(d[o]) ELSE d[o]]

\* AS FOUND order-dao.ts:381 disableOrderByAssets -- reads owner / balance
\* from chain, compares with the availableAmount column
HoldsEnough(d, o) == IF Amount = 1 THEN cBal[Maker(o)] >= 1
                     ELSE cBal[Maker(o)] >= d[o].avail
DisableNonOwners(d) ==
  [o \in Orders |-> IF d[o].fill /\ ~HoldsEnough(d, o)
                    THEN (IF Amount = 1 THEN Close(d[o]) ELSE Unfund(d[o]))
                    ELSE d[o]]

\* ghost: "ownership epoch" of an observation made at log position i = the
\* index of the last ownership-changing event at or before i
Epoch(i) == LET S == {j \in 1..i : log[j].t \in {"Fill", "Xfer"}}
            IN  IF S = {} THEN 0 ELSE CHOOSE j \in S : \A k \in S : k <= j

\* Without the statechart but with the comparison fixed: the remaining
\* quantity according to Seaport, not the availableAmount column.
DisableNonOwnersChain(d) ==
  [o \in Orders |-> IF d[o].fill /\ cBal[Maker(o)] < Amount - cFilled[o]
                    THEN Unfund(d[o]) ELSE d[o]]

OwnerWrite(newOwner, pos) ==
  /\ dbOwner'    = newOwner
  /\ staleWrite' = (staleWrite \/ ownerVer > Epoch(pos))
  /\ ownerVer'   = Epoch(pos)

\* AssetDao.syncOwnershipFromChain, reached from the fill handler and from
\* every Transfer log of a tx given to PUT orders/sync.  The owner is read
\* from chain (`ownerOf`) and every open listing of the token is re-derived;
\* the event's `to` only says which token to look at.
\* As found ("ownerFromChain"): the ERC-721 owner was the event argument `to`
\* and the listings of everybody else were disabled; as found
\* ("nftInvalidates") the ERC-1155 branch touched no order.
XferEffect(to, ver) ==
  \E ks \in ReadsFor(db, ver) :
  IF Amount = 1
  THEN LET a == IF Fix("ownerFromChain") THEN cOwner ELSE to
           v == IF Fix("ownerFromChain") THEN Len(log) ELSE ver
           d == IF Fix("ownerFromChain") /\ SC THEN RevalAllAt(db, ks)
                ELSE DisableNotOwnedBy(db, a)
       IN  /\ OwnerWrite(a, v)
           /\ db' = d
           /\ dirty' = (dirty \/ d # db)
           /\ terminal' = TermOf(d)
  ELSE IF Fix("nftInvalidates")
       THEN LET d == IF SC THEN RevalAllAt(db, ks) ELSE DisableNonOwnersChain(db)
            IN  /\ db' = d
                /\ dirty' = (dirty \/ d # db)
                /\ terminal' = TermOf(d)
                /\ UNCHANGED <<dbOwner, staleWrite, ownerVer>>
       ELSE UNCHANGED <<db, dbOwner, staleWrite, ownerVer, dirty, terminal>>

Finish(w) == IF w = "poller" THEN [h EXCEPT ![w].st = "save"]
             ELSE [h EXCEPT ![w] = Idle]

-----------------------------------------------------------------------------
Init ==
  /\ cBal     = [a \in Addr |-> IF a = "A" THEN Amount ELSE 0]
  /\ cCanc    = [o \in Orders |-> FALSE]
  /\ cFilled  = [o \in Orders |-> 0]
  /\ cCounter = {}
  /\ timeUp   = [o \in Orders |-> FALSE]
  /\ log      = <<>>
  /\ cBalPrev = cBal
  /\ db       = [o \in Orders |-> [ex |-> FALSE, fill |-> FALSE, canc |-> FALSE,
                                   exp |-> FALSE, avail |-> Amount, tier |-> 0,
                                   ctr |-> 0, canon |-> TRUE, rb |-> 0]]
  /\ sale     = [e \in 0..MaxEvents |-> 0]
  /\ dbOwner  = "A"
  /\ best     = NoOrder
  /\ prog = 0 /\ nftProg = 0 /\ nftSynced = 0
  /\ h        = [w \in Writers |-> Idle]
  /\ snap     = NoSnap
  /\ jobs     = [j \in 1..Jobs |-> "idle"]
  /\ dirty    = FALSE
  /\ bud      = [client |-> ClientBudget, sync |-> SyncBudget, fail |-> FailBudget,
                 crash |-> CrashBudget, forge |-> ForgeBudget,
                 disable |-> DisableBudget, xfer |-> XferBudget, view |-> ViewBudget,
                 ahead |-> AheadBudget]
  /\ terminal     = [o \in Orders |-> "none"]
  /\ evDone       = [e \in 0..MaxEvents |-> FALSE]
  /\ ownerVer     = 0
  /\ staleWrite   = FALSE
  /\ userDisabled = [o \in Orders |-> FALSE]
  /\ everUnf      = [o \in Orders |-> FALSE]

-----------------------------------------------------------------------------
(* ---------------- environment: the chain and its users ---------------- *)

ChainFill(o, q) ==               \* a buyer fulfils (part of) order o
  /\ Len(log) < MaxEvents
  /\ db[o].ex
  /\ ChainFillable(o)
  /\ q \in 1..(Amount - cFilled[o])
  /\ cBal[Maker(o)] >= q
  /\ LET bal == [cBal EXCEPT ![Maker(o)] = @ - q, ![Taker(o)] = @ + q]
         fil == [cFilled EXCEPT ![o] = @ + q]
     IN  /\ cBal' = bal /\ cFilled' = fil
         /\ everUnf' = EverUnfNext(bal, cCanc, fil, cCounter, timeUp)
  /\ log' = Append(log, [t |-> "Fill", o |-> o, from |-> Maker(o), to |-> Taker(o)])
  /\ cBalPrev' = cBal
  /\ UNCHANGED <<cCanc, cCounter, timeUp, dbV, procV, bud,
                 terminal, evDone, ownerVer, staleWrite, userDisabled>>

ChainCancel(o) ==                \* Seaport.cancel by the maker
  /\ Len(log) < MaxEvents
  /\ db[o].ex /\ ~cCanc[o]
  /\ cCanc' = [cCanc EXCEPT ![o] = TRUE]
  /\ everUnf' = EverUnfNext(cBal, cCanc', cFilled, cCounter, timeUp)
  /\ log' = Append(log, [t |-> "Cancel", o |-> o, from |-> Maker(o), to |-> Maker(o)])
  /\ cBalPrev' = cBal
  /\ UNCHANGED <<cBal, cFilled, cCounter, timeUp, dbV, procV, bud,
                 terminal, evDone, ownerVer, staleWrite, userDisabled>>

ChainCounter(a) ==               \* Seaport.incrementCounter by a maker
  /\ EnableCounter
  /\ Len(log) < MaxEvents
  /\ a \in {Maker(o) : o \in Orders} /\ a \notin cCounter
  /\ cCounter' = cCounter \cup {a}
  /\ everUnf' = EverUnfNext(cBal, cCanc, cFilled, cCounter', timeUp)
  /\ log' = Append(log, [t |-> "Counter", o |-> NoOrder, from |-> a, to |-> a])
  /\ cBalPrev' = cBal
  /\ UNCHANGED <<cBal, cCanc, cFilled, timeUp, dbV, procV, bud,
                 terminal, evDone, ownerVer, staleWrite, userDisabled>>

ChainXfer(a) ==                  \* plain transfer of one unit, not via Seaport
  /\ bud.xfer > 0
  /\ Len(log) < MaxEvents
  /\ a \in {"A", "B", "X"} /\ cBal[a] >= 1
  /\ LET b   == IF a = "X" THEN "A" ELSE "X"
         bal == [cBal EXCEPT ![a] = @ - 1, ![b] = @ + 1]
     IN  /\ cBal' = bal
         /\ everUnf' = EverUnfNext(bal, cCanc, cFilled, cCounter, timeUp)
         /\ log' = Append(log, [t |-> "Xfer", o |-> NoOrder, from |-> a, to |-> b])
  /\ cBalPrev' = cBal
  /\ bud' = [bud EXCEPT !.xfer = @ - 1]
  /\ UNCHANGED <<cCanc, cFilled, cCounter, timeUp, dbV, procV,
                 terminal, evDone, ownerVer, staleWrite, userDisabled>>

TimePasses(o) ==                 \* the order's endTime is reached
  /\ EnableExpiry
  /\ ~timeUp[o]
  /\ timeUp' = [timeUp EXCEPT ![o] = TRUE]
  /\ everUnf' = EverUnfNext(cBal, cCanc, cFilled, cCounter, timeUp')
  /\ UNCHANGED <<cBal, cCanc, cFilled, cCounter, log, cBalPrev, dbV, procV, bud,
                 terminal, evDone, ownerVer, staleWrite, userDisabled>>

-----------------------------------------------------------------------------
(* ---------------- POST api/v3/orders ---------------- *)
\* OrderService.createOrder: chain id and Seaport address must be the
\* configured ones, hash + signature are verified, the offerer must hold the
\* offered NFT on chain, the order must not be cancelled / filled / signed
\* with an old counter on chain and not past its end time, the hash must be
\* new.  The best listing is then recomputed (refreshDerived).
\* The order is signed with the maker's counter at that moment: after an
\* incrementCounter the maker signs new orders with the new counter, possibly
\* before the poller has handled the CounterIncremented log (finding G12).
\* As found ("statechart"): no end-time check; as found ("bestAtomic"): a fast
\* path replaced the stored best listing when the new order was cheaper,
\* without looking at whether either was still valid.
\* The counter is stored as text.  As found ("counterCanonical") any string
\* `@IsNumberString()` accepted and ethers parsed to the same number was
\* stored, e.g. "-0" for 0 (finding T8): canon = FALSE is such a second
\* representation of the same counter.  Now only the canonical unsigned
\* decimal (/^(0|[1-9][0-9]*)$/, < 2^256) is admitted.
CanonChoices == IF Fix("counterCanonical") THEN {TRUE} ELSE BOOLEAN
CreateOrder(o) ==
  /\ ~db[o].ex
  /\ CreateChecksOwner => cBal[Maker(o)] >= Amount
  /\ SC => ~timeUp[o]
  /\ \E canon \in CanonChoices :
       LET row == [ex |-> TRUE, fill |-> TRUE, canc |-> FALSE,
                   exp |-> FALSE, avail |-> Amount, tier |-> 0,
                   ctr |-> CtrOf(cCounter, Maker(o)), canon |-> canon,
                   \* review 6: the block of the creation-time reads (X2, X17)
                   rb |-> IF NodeLag THEN Len(log) ELSE 0]
       IN  \* Review 7 Y3 ("deriveAtCreate"): the order's state is derived
           \* from one chain read BEFORE it is stored and the row is stored
           \* with that state (active / unfunded; a maker who can not deliver
           \* is refused or stored closed) in the insert's transaction; a read
           \* that fails stores nothing (503, the client retries: a stutter
           \* step here).  Review 6 X2: the read is at a node at or past the
           \* latest observed block (NodeLag).  As found the derivation ran
           \* after the insert (afterOrderStored -> revalidate) and a failure
           \* was only logged: the row stayed as inserted, `active`, with
           \* nothing to retry it (FailBudget).  Without NodeLag and with
           \* CreateChecksOwner the derivation is the identity.
           \/ /\ \E k \in ReadPos(Len(log)) : db' = [db EXCEPT ![o] = RevalRow(row, o, k)]
              /\ UNCHANGED bud
           \/ /\ ~Fix("deriveAtCreate") /\ bud.fail > 0
              /\ db' = [db EXCEPT ![o] = row]
              /\ bud' = [bud EXCEPT !.fail = @ - 1]
  /\ IF Fix("bestAtomic")
     THEN dirty' = TRUE /\ UNCHANGED best
     ELSE /\ best' = IF best = NoOrder \/ Price(o) < Price(best) THEN o ELSE best
          /\ UNCHANGED dirty
  /\ everUnf' = [everUnf EXCEPT ![o] =
                  ~ChainOKc(cBal, cCanc, cFilled, cCounter, timeUp, o,
                            CtrOf(cCounter, Maker(o)))]
  /\ UNCHANGED <<chainV, sale, dbOwner, prog, nftProg, nftSynced, h, snap, jobs,
                 terminal, evDone, ownerVer, staleWrite, userDisabled>>

\* Review 5 V1: a LEGACY order, stored by the code before T1 checked the
\* counter (or kept open by migration 202612080042 with a counter Seaport
\* never had): its counter is above the maker's counter on chain.  Seaport
\* refuses it (until the maker increments to exactly that counter).  Only
\* in OrderLifecycle.ahead*.cfg (AheadBudget > 0).
LegacyAheadOrder(o) ==
  /\ bud.ahead > 0
  /\ ~db[o].ex
  /\ cBal[Maker(o)] >= Amount
  /\ ~timeUp[o]
  /\ db' = [db EXCEPT ![o] = [ex |-> TRUE, fill |-> TRUE, canc |-> FALSE,
                              exp |-> FALSE, avail |-> Amount, tier |-> 0,
                              ctr |-> CtrOf(cCounter, Maker(o)) + 1, canon |-> TRUE,
                              rb |-> 0]]
  /\ dirty' = TRUE
  /\ everUnf' = [everUnf EXCEPT ![o] = TRUE]
  /\ bud' = [bud EXCEPT !.ahead = @ - 1]
  /\ UNCHANGED <<chainV, sale, dbOwner, best, prog, nftProg, nftSynced, h, snap, jobs,
                 terminal, evDone, ownerVer, staleWrite, userDisabled>>

\* Review 5 V1: the start-up check (OrderStateService.invalidateCounterAhead,
\* run by OrderShapeSweepService at every start): every open order whose
\* counter is above its maker's counter read at a settled block is
\* invalidated.  Legacy rows exist before the start, so the model lets it
\* run whenever such an order exists.
\* Review 6 X17: as found ("chainTimeSettle") the settle rule compared the
\* block timestamp with created_at (the API host's clock): with that clock
\* slow, the head of a node that is behind (the counter before the maker's
\* last increment) looked settled, and an order signed with the new counter
\* was invalidated (SweepLag).  Now settled is chain time only.
SweepLag == IF Fix("chainTimeSettle") THEN {FALSE} ELSE BOOLEAN
SweepRc(a, lag) == IF lag /\ CtrOf(cCounter, a) = 1 THEN 0 ELSE CtrOf(cCounter, a)
AheadSweep ==
  /\ Fix("counterAhead")
  /\ \E lag \in SweepLag :
     LET S == {o \in Orders : db[o].ex /\ db[o].tier = 0
                              /\ db[o].ctr > SweepRc(Maker(o), lag)}
     IN  /\ S # {}
         /\ db' = [o \in Orders |-> IF o \in S THEN Close(db[o]) ELSE db[o]]
  /\ dirty' = TRUE
  /\ UNCHANGED <<chainV, sale, dbOwner, best, prog, nftProg, nftSynced, h, snap, jobs,
                 bud, ghostV>>

-----------------------------------------------------------------------------
(* ---------------- Seaport event-poller ---------------- *)
\* EventPollerService.evmPoll.  Batch size is abstracted to one event; the
\* Redis `event:` key is modelled in PollerProgress.tla.
PollNext ==
  /\ h["poller"].st = "idle"
  /\ prog < Len(log)
  /\ LET e == prog + 1 IN
       IF log[e].t = "Xfer"
       THEN /\ prog' = e                 \* not a Seaport log: nothing to do
            /\ UNCHANGED h
       ELSE /\ h' = [h EXCEPT !["poller"] =
                       [st |-> CASE log[e].t = "Fill"    -> "hist"
                                 [] log[e].t = "Cancel"  -> "cancel"
                                 [] log[e].t = "Counter" -> "counter",
                        e |-> e, o |-> log[e].o]]
            /\ UNCHANGED prog
  /\ UNCHANGED <<chainV, dbV, nftProg, nftSynced, snap, jobs, dirty, bud, ghostV>>

\* saveProgress -- reached when the handler of the event succeeded.  As found
\* ("retry") it was also reached when the handler threw (HFail).
PollSave ==
  /\ h["poller"].st = "save"
  /\ prog' = h["poller"].e
  /\ h' = [h EXCEPT !["poller"] = Idle]
  /\ UNCHANGED <<chainV, dbV, nftProg, nftSynced, snap, jobs, dirty, bud, ghostV>>

PollerCrash ==                   \* process dies; restart reads poller_progress
  /\ bud.crash > 0
  /\ h["poller"].st # "idle"
  /\ h' = [h EXCEPT !["poller"] = Idle]
  /\ bud' = [bud EXCEPT !.crash = @ - 1]
  /\ UNCHANGED <<chainV, dbV, prog, nftProg, nftSynced, snap, jobs, dirty, ghostV>>

-----------------------------------------------------------------------------
(* ---------------- handlers shared by poller and client sync ------------ *)
\* OrderService.handleOrderFulfilledEvent
\*   hist    look for the sale row of this log
\*   ins     OrderStateService.applyFill: the sale row (unique per chain log),
\*           the remaining quantity and, when nothing remains, the state --
\*           one database transaction
\*   own     AssetDao.syncOwnershipFromChain: owner from chain, listings of
\*           the token re-derived
\* As found ("idempotent") an existing sale row ended the handler at once,
\* the row was written BEFORE the order was touched, and the order was
\* updated last (status), each a separate statement.

HHist(w) ==
  /\ h[w].st = "hist"
  /\ h' = IF Fix("idempotent") THEN [h EXCEPT ![w].st = "ins"]
          ELSE IF sale[h[w].e] >= 1 THEN Finish(w)
          ELSE [h EXCEPT ![w].st = "ins"]
  /\ UNCHANGED <<chainV, dbV, prog, nftProg, nftSynced, snap, jobs, dirty, bud, ghostV>>

\* What a fill does to the order row: Seaport's absolute figure (never a
\* delta, never increasing), filled when nothing is left.
\* AbsoluteFill = FALSE is a mutation used to sanity-check S4.
FillRow(o) ==
  LET av == IF AbsoluteFill THEN Amount - cFilled[o]
            ELSE IF db[o].avail > 0 THEN db[o].avail - 1 ELSE 0
      r  == [db[o] EXCEPT !.avail = Min(@, av)]
  IN  IF cFilled[o] = Amount THEN FinalFill(r) ELSE r

\* bulkCreate(ignoreDuplicates) on the unique index of the log
HIns(w) ==
  /\ h[w].st = "ins"
  /\ sale' = [sale EXCEPT ![h[w].e] = IF HasUniqueIndex THEN 1 ELSE @ + 1]
  /\ h' = [h EXCEPT ![w].st = "own"]
  /\ IF Fix("idempotent")
     THEN LET o == EvOrder(h[w]) IN
            /\ db' = [db EXCEPT ![o] = FillRow(o)]
            /\ terminal' = TermOf(db')
            /\ evDone' = [evDone EXCEPT ![h[w].e] = TRUE]
     ELSE UNCHANGED <<db, terminal, evDone>>
  /\ UNCHANGED <<chainV, dbOwner, best, prog, nftProg, nftSynced, snap, jobs,
                 dirty, bud, ownerVer, staleWrite, userDisabled, everUnf>>

HOwn(w) ==
  /\ h[w].st = "own"
  \* as found (V1) the re-derivation of the token's listings threw a
  \* transient error: the handler is retried (RetryStuck), never finishes
  /\ ~RevalStuck
  /\ XferEffect(EvTo(h[w]), h[w].e)
  /\ h' = [h EXCEPT ![w].st = IF Fix("idempotent") THEN "extra" ELSE "status"]
  /\ UNCHANGED <<chainV, sale, best, prog, nftProg, nftSynced, snap, jobs,
                 bud, evDone, userDisabled, everUnf>>

\* AS FOUND ONLY ("idempotent" in AsFound): order.service.ts:3930
\* getOrderStatus on chain NOW, availableAmount := start - start*filled/size,
\* isFillable := false when it reaches 0; then disableOrderByAssets.
HStatus(w) ==
  /\ h[w].st = "status"
  /\ LET o         == EvOrder(h[w])
         validated == cFilled[o] > 0 /\ ~cCanc[o]
         av        == IF AbsoluteFill THEN Amount - cFilled[o]
                      ELSE IF db[o].avail > 0 THEN db[o].avail - 1 ELSE 0
         d1        == IF validated
                      THEN [db EXCEPT ![o] =
                              IF av = 0 THEN FinalFill([@ EXCEPT !.avail = av])
                              ELSE [@ EXCEPT !.avail = av]]
                      ELSE db
     IN  /\ db' = DisableNonOwners(d1)
         /\ terminal' = [terminal EXCEPT ![o] =
                           IF validated /\ av = 0 THEN "filled" ELSE @]
  /\ evDone' = [evDone EXCEPT ![h[w].e] = TRUE]
  /\ h' = [h EXCEPT ![w].st = "extra"]
  /\ UNCHANGED <<chainV, sale, dbOwner, best, prog, nftProg, nftSynced, snap, jobs,
                 dirty, bud, ownerVer, staleWrite, userDisabled, everUnf>>

\* OrderStateService.applyCancel: Seaport is asked.  Completely filled ->
\* filled (decision 6: a maker may cancel a filled order; it stays filled);
\* cancelled -> cancelled; neither -> nothing is recorded.
\* As found ("statechart"): an unconditional write of cancelled.
HCancel(w) ==
  /\ h[w].st = "cancel"
  /\ LET o == EvOrder(h[w]) IN
       IF SC
       THEN /\ db' = [db EXCEPT ![o] =
                        IF cFilled[o] = Amount THEN FinalFill([@ EXCEPT !.avail = 0])
                        ELSE IF cCanc[o] THEN FinalCanc(@) ELSE @]
            /\ terminal' = TermOf(db')
       ELSE /\ db' = [db EXCEPT ![o] = FinalCanc(@)]
            /\ terminal' = [terminal EXCEPT ![o] = "cancelled"]
  /\ evDone' = [evDone EXCEPT ![h[w].e] = TRUE]
  /\ h' = [h EXCEPT ![w].st = "extra"]
  /\ UNCHANGED <<chainV, sale, dbOwner, best, prog, nftProg, nftSynced, snap, jobs,
                 dirty, bud, ownerVer, staleWrite, userDisabled, everUnf>>

\* OrderStateService.cancelAllOf (CounterIncremented) -- poller only; the
\* client sync path has no CounterIncremented branch.  Every order of the
\* offerer that is not final and was signed with a counter BELOW the new one
\* (the log carries newCounter; here always 1), on the emitting Seaport (one
\* Seaport in this model); as found: only the fillable ones (no statechart),
\* and ("counterFilter") whatever counter the order was signed with.
\* As found ("counterCanonical") the SQL also required counter ~ '^[0-9]+$'
\* before comparing numerically, so a row whose counter text is a second
\* representation of the number ("-0") was never selected (finding T8).
\* Now the comparison is numeric on a value admitted only in canonical form.
HCounter ==
  /\ h["poller"].st = "counter"
  /\ LET a   == log[h["poller"].e].from
         older(o) == /\ Fix("counterFilter") => db[o].ctr < 1
                     /\ ~Fix("counterCanonical") => db[o].canon
         hit == IF SC THEN {o \in Orders : Maker(o) = a /\ db[o].ex /\ db[o].tier < 2
                                            /\ older(o)}
                ELSE {o \in Orders : Maker(o) = a /\ db[o].ex /\ db[o].fill /\ ~db[o].canc
                                    /\ older(o)}
     IN  /\ db' = [o \in Orders |-> IF o \in hit THEN FinalCanc(db[o]) ELSE db[o]]
         /\ terminal' = [o \in Orders |-> IF o \in hit THEN "cancelled" ELSE terminal[o]]
  /\ evDone' = [evDone EXCEPT ![h["poller"].e] = TRUE]
  /\ h' = [h EXCEPT !["poller"].st = "extra"]
  /\ UNCHANGED <<chainV, sale, dbOwner, best, prog, nftProg, nftSynced, snap, jobs,
                 dirty, bud, ownerVer, staleWrite, userDisabled, everUnf>>

\* OrderStateService.afterTransition / refreshDerived: best orders recomputed
HExtra(w) ==
  /\ h[w].st = "extra"
  /\ dirty' = TRUE
  /\ h' = Finish(w)
  /\ UNCHANGED <<chainV, dbV, prog, nftProg, nftSynced, snap, jobs, bud, ghostV>>

\* An RPC or DB call inside the handler throws.  Poller: progress stops in
\* front of the event and the next poll handles it again (as found, "retry":
\* logged, swallowed, progress saved).  Client: the per-log try/catch turns
\* it into a debug string; the poller will still handle the event.
HFail(w) ==
  /\ bud.fail > 0
  /\ h[w].st \in {"ins", "own", "status", "cancel", "counter"}
  /\ h' = IF w = "poller" /\ Fix("retry") THEN [h EXCEPT ![w] = Idle] ELSE Finish(w)
  /\ bud' = [bud EXCEPT !.fail = @ - 1]
  /\ UNCHANGED <<chainV, dbV, prog, nftProg, nftSynced, snap, jobs, dirty, ghostV>>

-----------------------------------------------------------------------------
(* ---------------- PUT orders/sync/:chainId/:txHash ---------------- *)
\* OrderService.syncSeaportOrderByTxHash.  Unauthenticated, any tx hash of
\* the configured chain, any number of times.  Every Transfer log of the
\* receipt goes through syncOwnershipFromChain; a log with the OrderFulfilled
\* / OrderCancelled topic0 goes to the handlers only if the configured
\* Seaport emitted it (as found, "checkEmitter": any emitter).  The
\* transfer-log effect is applied first; in the code the logs of one receipt
\* run concurrently.
ClientSync(e) ==
  /\ bud.client > 0
  /\ h["client"].st = "idle"
  /\ e \in 1..Len(log)
  /\ IF log[e].t \in {"Fill", "Xfer"}
     THEN XferEffect(log[e].to, e)
     ELSE UNCHANGED <<db, dbOwner, staleWrite, ownerVer, dirty, terminal>>
  /\ h' = [h EXCEPT !["client"] =
             CASE log[e].t = "Fill"   -> [st |-> "hist",   e |-> e, o |-> log[e].o]
               [] log[e].t = "Cancel" -> [st |-> "cancel", e |-> e, o |-> log[e].o]
               [] OTHER               -> Idle]
  /\ bud' = [bud EXCEPT !.client = @ - 1]
  /\ UNCHANGED <<chainV, sale, best, prog, nftProg, nftSynced, snap, jobs,
                 evDone, userDisabled, everUnf>>

\* A transaction of the attacker's own contract that emits a log with the
\* OrderCancelled / OrderFulfilled topic0 and a victim's order hash.  Only
\* possible as found: such a log is now dropped before any handler runs.
ForgedSync(o, kind) ==
  /\ ~Fix("checkEmitter")
  /\ bud.forge > 0
  /\ h["client"].st = "idle"
  /\ db[o].ex
  /\ h' = [h EXCEPT !["client"] = [st |-> kind, e |-> 0, o |-> o]]
  /\ bud' = [bud EXCEPT !.forge = @ - 1]
  /\ UNCHANGED <<chainV, dbV, prog, nftProg, nftSynced, snap, jobs, dirty, ghostV>>

-----------------------------------------------------------------------------
(* ---------------- GET orders/sync (by hash) ---------------- *)
\* OrderService.syncOrderByHash -> OrderStateService.revalidate.
\* Unauthenticated.  The row (with its version) is read, then the chain,
\* through the order's own Seaport; the result is written only if the version
\* is unchanged, otherwise everything is read again.  A successful write is
\* therefore never older than a write it follows: read and write are one step
\* here (SyncWrite uses the chain as it is at write time).
\* As found ("syncAtomic"): the chain was read first and all four flags were
\* written unconditionally many RPC calls later (SyncWrite uses `snap`), and
\* the maker's balance was compared with the availableAmount column as read
\* at the start.
SyncRead(o) ==
  /\ bud.sync > 0
  /\ snap.o = NoOrder
  /\ db[o].ex
  /\ \E rc \in ReadCounters(Maker(o)) :
       snap' = [o |-> o, canc |-> cCanc[o], filled |-> cFilled[o],
                bal |-> cBal[Maker(o)], rc |-> rc,
                \* settled (V1): the node answered the counter of now, i.e.
                \* of a block after the order was stored; a lagging node
                \* answered the one before the last increment
                st |-> (rc = CtrOf(cCounter, Maker(o))),
                dbExp |-> db[o].exp, dbAvail |-> db[o].avail, tUp |-> timeUp[o]]
  /\ bud' = [bud EXCEPT !.sync = @ - 1]
  /\ UNCHANGED <<chainV, dbV, prog, nftProg, nftSynced, h, jobs, dirty, ghostV>>

SyncWrite ==
  /\ snap.o # NoOrder
  \* the counter as the node answering the (now: write-time) read sees it:
  \* possibly a node that is behind (review 4, ReadCounters)
  /\ \E lagRc \in ReadCounters(Maker(snap.o)),
        \* review 6 X2: the owner / balance read names the latest block the
        \* server observed and the order's own last read block
        k \in ReadPos(Need(db, snap.o, Observed)) :
     \E
        \* review 6 X17: as found ("chainTimeSettle") a read was "settled"
        \* when its block's timestamp was 120 s past created_at, the API
        \* host's clock: a host clock that is slow made a lagging node's
        \* lower counter look settled.  Now settled means the read's block
        \* is (120 s of chain time) past the block of the creation-time
        \* counter read: a block at which the order's counter was current.
        stc \in (IF Fix("chainTimeSettle") THEN {lagRc = CtrOf(cCounter, Maker(snap.o))}
                 ELSE {lagRc = CtrOf(cCounter, Maker(snap.o)), TRUE}) :
     LET o  == snap.o
         s  == IF Fix("syncAtomic")
               THEN [o |-> o, canc |-> cCanc[o], filled |-> cFilled[o],
                     bal |-> BalAt(k)[Maker(o)], rc |-> lagRc,
                     st |-> stc,
                     dbExp |-> db[o].exp, dbAvail |-> db[o].avail, tUp |-> timeUp[o]]
               ELSE snap
         av == IF s.filled > 0 THEN Amount - s.filled ELSE db[o].avail
         need  == IF Fix("syncAtomic") THEN Amount - s.filled ELSE s.dbAvail
         ownOK == s.bal >= need
         f  == /\ ownOK /\ s.rc = db[o].ctr /\ ~s.tUp /\ ~s.canc
               /\ ~(s.filled = Amount)
         dec == Decide(db[o], o, s.canc, s.filled,
                       \* balance vs what is left according to Seaport
                       \* (as found: vs the stale availableAmount)
                       IF ownOK THEN Amount ELSE 0, s.rc, s.tUp, s.st)
     IN  db' = [db EXCEPT ![o] =
                  IF SC
                  THEN (IF NodeLag /\ dec # @ THEN [dec EXCEPT !.rb = Max(@, k)] ELSE dec)
                  ELSE [@ EXCEPT !.fill  = f,
                                 !.exp   = s.dbExp \/ s.tUp,
                                 !.canc  = s.canc,
                                 !.avail = av]]
  /\ terminal' = TermOf(db')
  /\ dirty' = TRUE
  /\ snap'  = NoSnap
  /\ UNCHANGED <<chainV, sale, dbOwner, best, prog, nftProg, nftSynced, h, jobs,
                 bud, evDone, ownerVer, staleWrite, userDisabled, everUnf>>

-----------------------------------------------------------------------------
(* ---------------- PUT orders/disable (JWT) ---------------- *)
\* OrderService.disableOrder -> OrderStateService.disable: the open orders of
\* the account, to the closed state `disabled` (decision 1: final).
Disable(o) ==
  /\ bud.disable > 0
  /\ db[o].ex
  /\ IF SC THEN db[o].tier = 0 ELSE db[o].fill
  /\ db' = [db EXCEPT ![o] = Close(@)]
  /\ userDisabled' = [userDisabled EXCEPT ![o] = TRUE]
  /\ dirty' = TRUE
  /\ bud' = [bud EXCEPT !.disable = @ - 1]
  /\ UNCHANGED <<chainV, sale, dbOwner, best, prog, nftProg, nftSynced, h, snap, jobs,
                 terminal, evDone, ownerVer, staleWrite, everUnf>>

-----------------------------------------------------------------------------
(* ---------------- crons ---------------- *)
\* OrderStateService.expireDue (every 30 s): every open order past its end
\* time, in batches until none is left; best orders are recomputed.
\* As found: fillable ones only, and nothing was recomputed.
SweepSet == IF SC THEN {o \in Orders : db[o].ex /\ timeUp[o] /\ db[o].tier = 0}
            ELSE {o \in Orders : db[o].ex /\ timeUp[o] /\ db[o].fill /\ ~db[o].exp}
Sweep ==
  /\ SweepSet # {}
  /\ db' = [o \in Orders |-> IF o \in SweepSet THEN CloseExp(db[o]) ELSE db[o]]
  /\ dirty' = (dirty \/ SC)
  /\ UNCHANGED <<chainV, sale, dbOwner, best, prog, nftProg, nftSynced, h, snap, jobs,
                 bud, ghostV>>

\* OrderTasksService._checkExtraOrder (every 30 s): assets whose stored best
\* order is not active, or is past its end time.
BestIsDead == best # NoOrder /\ (\/ ~db[best].fill \/ db[best].exp
                                \/ (Fix("bestAtomic") /\ timeUp[best]))
CheckExtra ==
  /\ BestIsDead /\ ~dirty
  /\ dirty' = TRUE
  /\ UNCHANGED <<chainV, dbV, prog, nftProg, nftSynced, h, snap, jobs, bud, ghostV>>

\* AssetExtraDao.refreshBestOrders: the asset_extra row is locked, then one
\* statement selects and writes -- atomic.  As found ("bestAtomic"): SELECT
\* the cheapest fillable listing, later UPDATE asset_extra; two may overlap.
JobRead(j) ==
  /\ dirty /\ jobs[j] = "idle"
  /\ dirty' = FALSE
  /\ IF Fix("bestAtomic")
     THEN best' = BestCalc /\ UNCHANGED jobs
     ELSE jobs' = [jobs EXCEPT ![j] = BestCalc] /\ UNCHANGED best
  /\ UNCHANGED <<chainV, db, sale, dbOwner, prog, nftProg, nftSynced, h, snap, bud, ghostV>>

JobWrite(j) ==
  /\ jobs[j] # "idle"
  /\ best' = jobs[j]
  /\ jobs' = [jobs EXCEPT ![j] = "idle"]
  /\ UNCHANGED <<chainV, db, sale, dbOwner, prog, nftProg, nftSynced, h, snap, dirty,
                 bud, ghostV>>

-----------------------------------------------------------------------------
(* ---------------- asset detail page ---------------- *)
\* AssetService.checkAssetOrderStatus: the asset's stored best listing is
\* re-derived from chain (OrderStateService.revalidate) and the best listing
\* recomputed.
\* As found ("view"): when the best listing's maker was no longer the owner
\* (ERC-721) / held less than startAmount (ERC-1155) it was set unfillable
\* and the best listing set to NULL without a recompute.
ViewAsset ==
  /\ bud.view > 0
  /\ best # NoOrder
  /\ IF Fix("view") /\ SC
     \* review 6 X2: a read path names the latest block the server observed
     THEN \E k \in ReadPos(Need(db, best, Observed)) :
          LET d == [db EXCEPT ![best] = RevalRow(db[best], best, k)] IN
            /\ d # db
            /\ db' = d
            /\ terminal' = TermOf(d)
            /\ dirty' = TRUE /\ UNCHANGED best
     ELSE /\ IF Amount = 1 THEN cOwner # Maker(best)
             ELSE cBal[Maker(best)] <
                    (IF Fix("view") THEN Amount - cFilled[best] ELSE Amount)
          /\ db' = [db EXCEPT ![best] =
                      IF Amount = 1 THEN Close(@) ELSE Unfund(@)]
          /\ IF Fix("view") THEN dirty' = TRUE /\ UNCHANGED best
             ELSE best' = NoOrder /\ UNCHANGED dirty
          /\ UNCHANGED terminal
  /\ bud' = [bud EXCEPT !.view = @ - 1]
  /\ UNCHANGED <<chainV, sale, dbOwner, prog, nftProg, nftSynced, h, snap, jobs,
                 evDone, ownerVer, staleWrite, userDisabled, everUnf>>

-----------------------------------------------------------------------------
(* ---------------- an infrastructure failure on a read path ------------ *)
\* Review 8 A2 / Z11: a read path that re-checks the stored best order
\* (OrderDao.getBestCollectionOffer: `revalidateThrottled` of the candidate,
\* its state-store throttle key, the chain read; the asset page) meets an
\* infrastructure failure: the state store (Redis) does not answer, the RPC
\* endpoint fails transiently, Postgres drops the connection.  `best`
\* stands for every derived best pointer (asset best listing / offer,
\* collections.best_collection_offer_order_id and its cached answer).
\* Now ("infraNoVerdict"): the failure is an infrastructure error type
\* (common/errors), rethrown by every catch on the way: the request answers
\* 503 with Retry-After and nothing is written.  As found the catch-all of
\* getBestCollectionOffer turned it into "not known payable": the candidate
\* was skipped, the pointer set NULL and `none` cached - with no recompute
\* scheduled (dirty unchanged).
InfraFault ==
  /\ bud.fail > 0
  /\ best # NoOrder
  /\ bud' = [bud EXCEPT !.fail = @ - 1]
  /\ IF Fix("infraNoVerdict") THEN UNCHANGED best ELSE best' = NoOrder
  /\ UNCHANGED <<chainV, db, sale, dbOwner, prog, nftProg, nftSynced, h, snap, jobs,
                 dirty, ghostV>>

-----------------------------------------------------------------------------
(* ---------------- NFT transfer poller ---------------- *)
\* EventPollerNftTransferService.syncTransferredAsset ->
\* AssetDao.syncOwnershipFromChain.  The owner row (ERC-721) / the balance
\* rows (ERC-1155) are rewritten from chain and every open listing of the
\* token is re-derived: an ERC-721 listing whose maker lost the token is
\* invalidated for good, an ERC-1155 listing is unfunded while its maker
\* holds too few units and active again when they are back (decision 9).
\* A sync that fails leaves the checkpoint in front of the block.
\* As found: ERC-1155 touched no order ("nftInvalidates"); a failed sync was
\* logged and the block marked done ("retry").  (Burns are not modelled.)
NftNext(ok) ==
  /\ nftProg < Len(log)
  /\ LET e == nftProg + 1 IN
       /\ IF log[e].t \in {"Fill", "Xfer"} /\ nftSynced < e
          THEN IF ok
               THEN \* as found (V1): the sync threw (RetryStuck)
                    /\ ~RevalStuck
                    /\ nftSynced' = Len(log)
                    \* review 6 X2: the round's head (the block its logs
                    \* were read up to) is the required block of every read
                    /\ \E ks \in ReadsFor(db, Len(log)) :
                     IF Amount = 1
                       THEN /\ OwnerWrite(cOwner, Len(log))
                            /\ db' = IF SC THEN RevalAllAt(db, ks)
                                     ELSE DisableNotOwnedBy(db, cOwner)
                            /\ dirty' = (dirty \/ db' # db)
                       ELSE /\ UNCHANGED <<dbOwner, staleWrite, ownerVer>>
                            /\ IF Fix("nftInvalidates")
                               THEN /\ db' = IF SC THEN RevalAllAt(db, ks)
                                             ELSE DisableNonOwnersChain(db)
                                    /\ dirty' = TRUE
                               ELSE UNCHANGED <<db, dirty>>
                    /\ terminal' = TermOf(db')
                    /\ UNCHANGED bud
                    /\ nftProg' = e
               ELSE \* the chain could not be read
                    /\ bud.fail > 0
                    /\ bud' = [bud EXCEPT !.fail = @ - 1]
                    /\ nftProg' = IF Fix("retry") THEN nftProg ELSE e
                    /\ UNCHANGED <<nftSynced, dbOwner, staleWrite, ownerVer, db, dirty,
                                   terminal>>
          ELSE /\ ok
               /\ nftProg' = e
               /\ UNCHANGED <<nftSynced, dbOwner, staleWrite, ownerVer, db, dirty, bud,
                              terminal>>
  /\ UNCHANGED <<chainV, sale, best, prog, h, snap, jobs,
                 evDone, userDisabled, everUnf>>

\* As found (V1): a poller whose event reaches the re-derivation of a
\* counter-ahead listing retries it for ever (a transient error: never an
\* attempt, never parked) - the state does not change.
RetryStuck ==
  /\ RevalStuck
  /\ \/ h["poller"].st = "own"
     \/ (nftProg < Len(log) /\ log[nftProg + 1].t \in {"Fill", "Xfer"}
         /\ nftSynced < nftProg + 1)
  /\ UNCHANGED vars

-----------------------------------------------------------------------------
\* Nothing in flight and nothing left for any background process to do.
Quiescent ==
  /\ \A w \in Writers : h[w].st = "idle"
  /\ snap.o = NoOrder
  /\ \A j \in 1..Jobs : jobs[j] = "idle"
  /\ ~dirty
  /\ prog = Len(log) /\ nftProg = Len(log)
  /\ SweepSet = {}
  /\ ~BestIsDead
  /\ (Fix("counterAhead") => AheadSet = {})

Done == Quiescent /\ UNCHANGED vars

Sys ==   \* steps the system takes on its own (fairness is put on these)
  \/ PollNext \/ PollSave \/ HCounter
  \/ \E w \in Writers : HHist(w) \/ HIns(w) \/ HOwn(w) \/ HStatus(w) \/ HCancel(w) \/ HExtra(w)
  \/ SyncWrite \/ Sweep \/ CheckExtra \/ AheadSweep
  \/ \E j \in 1..Jobs : JobRead(j) \/ JobWrite(j)
  \/ NftNext(TRUE)

Env ==
  \/ \E o \in Orders : \/ CreateOrder(o) \/ ChainCancel(o) \/ TimePasses(o)
                       \/ LegacyAheadOrder(o)
                       \/ SyncRead(o) \/ Disable(o)
                       \/ \E q \in 1..Amount : ChainFill(o, q)
                       \/ \E k \in {"cancel", "hist"} : ForgedSync(o, k)
  \/ \E a \in Addr : ChainCounter(a) \/ ChainXfer(a)
  \/ \E e \in 1..MaxEvents : ClientSync(e)
  \/ \E w \in Writers : HFail(w)
  \/ PollerCrash \/ ViewAsset \/ NftNext(FALSE) \/ RetryStuck
  \/ InfraFault

Next == Sys \/ Env \/ Done

Spec     == Init /\ [][Next]_vars
FairSpec == Spec /\ WF_vars(Sys)

-----------------------------------------------------------------------------
(* ============================ PROPERTIES ============================ *)

TypeOK ==
  /\ cBal \in [Addr -> 0..Amount]
  /\ cCanc \in [Orders -> BOOLEAN] /\ cFilled \in [Orders -> 0..Amount]
  /\ cCounter \subseteq Addr /\ timeUp \in [Orders -> BOOLEAN]
  /\ cBalPrev \in [Addr -> 0..Amount]
  /\ Len(log) <= MaxEvents
  /\ \A o \in Orders : /\ db[o].ex \in BOOLEAN /\ db[o].fill \in BOOLEAN
                       /\ db[o].canc \in BOOLEAN /\ db[o].exp \in BOOLEAN
                       /\ db[o].avail \in 0..Amount /\ db[o].tier \in 0..2
                       /\ db[o].ctr \in 0..2 /\ db[o].canon \in BOOLEAN
                       /\ db[o].rb \in 0..MaxEvents
  /\ dbOwner \in Addr /\ best \in Orders \cup {NoOrder}
  /\ prog \in 0..MaxEvents /\ nftProg \in 0..MaxEvents /\ nftSynced \in 0..MaxEvents
  /\ \A w \in Writers : h[w].st \in {"idle", "hist", "ins", "own", "status",
                                     "cancel", "counter", "extra", "save"}
  /\ \A j \in 1..Jobs : jobs[j] \in Orders \cup {NoOrder, "idle"}
  /\ dirty \in BOOLEAN /\ staleWrite \in BOOLEAN
  \* structural: asset_extra has ONE best_listing_order_id column per asset
  \* (asset_id is UNIQUE), so "at most one best listing" cannot be violated.

\* S1  a cancelled or fully filled order never becomes active again
S1_NoResurrection == \A o \in Orders : terminal[o] # "none" => ~db[o].fill

\* S2  one SALE history row per (tx, order)
S2_NoDoubleFillRecord == \A e \in 0..MaxEvents : sale[e] <= 1

\* S3  an older observation never overwrites a newer one (owner row)
S3_NoStaleOverwrite == ~staleWrite

\* S4  the DB never shows more filled than the chain, never more than Amount
S4_FilledWithinAmount ==
  \A o \in Orders : db[o].avail \in 0..Amount /\ Amount - db[o].avail <= cFilled[o]

BestValid == best # NoOrder =>
               /\ db[best].ex /\ db[best].fill /\ ~db[best].exp
               /\ ChainFillable(best)
\* S5  the best listing is an active, unexpired order whose maker owns the token
S5_BestListingValid_Strict    == BestValid
S5_BestListingValid_Quiescent == Quiescent => BestValid
\* S5c ... and it is the cheapest such order
S5c_BestListingIsCheapest_Quiescent == Quiescent => best = BestCalc

\* S6  nothing unbuyable is offered as buyable once the system has caught up
S6_NoUnbuyableOffered_Quiescent ==
  Quiescent => \A o \in Orders : db[o].fill => ChainFillable(o)

\* S7  progress never passes a Seaport event whose effect was not applied
S7_ProgressOnlyPastApplied ==
  \A e \in 1..prog : log[e].t # "Xfer" => evDone[e]

\* S8  the DB never records an on-chain fact that did not happen
S8_NoPhantomFacts ==
  /\ \A o \in Orders : db[o].canc => (cCanc[o] \/ ~SigOK(db, o))
  /\ sale[0] = 0
  /\ \A e \in 1..Len(log) : sale[e] > 0 => log[e].t = "Fill"

\* S8b an order signed with the maker's current counter is never cancelled
\*     by a CounterIncremented (to that counter): an order the DB records as
\*     cancelled without a Seaport cancel was signed with an older counter
\*     (finding G12; T5 guard in verification/statechart-order.md)
S8b_CounterCancelsOnlyOlder ==
  \A o \in Orders : (db[o].ex /\ db[o].canc /\ ~cCanc[o])
                     => db[o].ctr < CtrOf(cCounter, Maker(o))

\* S8c once CounterIncremented has been handled, no order signed with an
\*     older counter is still open, whatever text its counter was stored as
\*     (finding T8: a "-0" row escaped the text filter of cancelAllOf)
S8c_CounterCancelsAllOlder_Quiescent ==
  Quiescent => \A o \in Orders :
    (db[o].ex /\ db[o].ctr < CtrOf(cCounter, Maker(o))) => (db[o].tier > 0 \/ ~SC)

\* S9  an order that has been executable ever since it was stored, and that
\*     its maker did not disable, is never delisted by the server
S9_NoFalseDelisting ==
  \A o \in Orders :
    (db[o].ex /\ ChainFillable(o) /\ ~everUnf[o] /\ ~userDisabled[o]) => db[o].fill

\* L1 (as a quiescence invariant) every fill / cancel on chain is reflected
L1_EventsReflected_Quiescent ==
  Quiescent => \A o \in Orders :
     \* (a completely filled order that its maker cancels stays filled)
     db[o].ex => /\ (cCanc[o] => (db[o].canc \/ (SC /\ cFilled[o] = Amount)))
                 /\ (~cCanc[o] => db[o].avail = Amount - cFilled[o])
                 /\ (cFilled[o] = Amount => ~db[o].fill)

\* L2 (as a quiescence invariant) DB owner = chain owner
L2_OwnerReflected_Quiescent ==
  (Quiescent /\ Amount = 1) => dbOwner = cOwner

\* L1 / L2 as real temporal properties, checked under FairSpec
L_EventuallyConsistent ==
  <>[](\A o \in Orders : db[o].fill => ChainFillable(o))
L_OwnerEventuallyCorrect ==
  <>[](Amount = 1 => dbOwner = cOwner)

\* Review 5 V1: one order that can not be re-derived (a legacy listing whose
\* counter is above its maker's) never stalls a poller: both pollers reach
\* the end of the log.  As found ("counterAhead") a transfer or a fill of its
\* token held the NFT poller / the Seaport poller in front of that event
\* for ever (a transient error is never parked).
L_PollersReachHead == <>[](prog = Len(log) /\ nftProg = Len(log))

\* Review 5 V1: an open order with a counter above its maker's (Seaport
\* refuses it) is not offered once the system has caught up.
S6b_NoCounterAheadOffered_Quiescent ==
  Quiescent => \A o \in Orders : (db[o].ex /\ db[o].ctr > CtrOf(cCounter, Maker(o))) => ~db[o].fill

\* S10 (review 8 A2) an infrastructure error never changes order state or a
\*     derived pointer: a step in which an infrastructure failure happens
\*     (a fail budget is spent: a handler's RPC / DB error, the NFT
\*     poller's chain read, a read path's state store / RPC failure, a
\*     creation-time read) leaves every order row and the best pointer as
\*     they were.  As found ("infraNoVerdict", Z11) the read path nulled the
\*     pointer; as found ("deriveAtCreate", Y3) the failed creation-time
\*     derivation stored the order `active`.
S10_InfraErrorChangesNothing ==
  [][bud'.fail < bud.fail => (db' = db /\ best' = best)]_vars

\* ---- properties that depend on a product decision (see invariants.md) ----
\* S1b  the statechart, as a property of every step: a closed or final order
\*      is never offered again, never moves back, and a final one keeps its
\*      outcome (vacuous as found: there was no such state)
S1b_ClosedNeverReopens ==
  [][\A o \in Orders :
        /\ db[o].tier > 0 => (db'[o].tier >= db[o].tier /\ ~db'[o].fill)
        /\ db[o].tier = 2 => (db'[o].tier = 2 /\ db'[o].canc = db[o].canc)]_vars

\* ---- properties that were open product questions (verification/decisions.md)
\* P1  an order disabled by its maker stays disabled            (decision 1)
P1_DisabledStaysDisabled == \A o \in Orders : userDisabled[o] => ~db[o].fill
\* P2  an order that was once unexecutable never comes back.  CAN NOT HOLD:
\*     a token that left its maker and returned before any process looked is
\*     indistinguishable from one that never left.  Kept so that nobody
\*     re-adds it; decision 2 is P2b.
P2_OnceDeadStaysDead_Quiescent ==
  Quiescent => \A o \in Orders : everUnf[o] => ~db[o].fill
\* P2b an order the server has closed (expired, disabled, NFT left its
\*     maker) or finished (filled, cancelled) is never offered  (decision 2)
P2b_ClosedIsNotOffered == \A o \in Orders : db[o].tier > 0 => ~db[o].fill

=============================================================================
