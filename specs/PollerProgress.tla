--------------------------- MODULE PollerProgress ---------------------------
(***************************************************************************)
(* Checkpoint, de-dup key and dead letters of the event pollers            *)
(* (apps/server/src/microservice/event-poller/event-poller.service.ts,     *)
(*  ...-nft-transfer/event-poller-nft-transfer.service.ts,                 *)
(*  apps/server/src/common/utils/poller-retry.ts).                         *)
(*                                                                         *)
(*   evmPoll      from := poller_progress.last_polled_block + 1            *)
(*                events := getLogs(from .. to), in one JSON-RPC batch     *)
(*                  with eth_getBlockByNumber(to): no header of `to` (the  *)
(*                  node that answered is behind) is an RPC error, nothing *)
(*                  is saved (finding S11)                                 *)
(*                for each event: parked -> skip; else handleEvent         *)
(*                a failed event: progress stops in front of its block.   *)
(*                  Two classes of error (isTransientError):               *)
(*                  - transient (RPC down / timeout / 5xx / rate limit /   *)
(*                    node behind, "not yet visible"): retried with capped *)
(*                    backoff for as long as it takes, attempts unchanged  *)
(*                  - deterministic (the handler itself fails): attempts   *)
(*                    + 1; at MaxAttempts it is parked in                  *)
(*                    poller_dead_letter (the poller moves on)             *)
(*                else saveProgress(to)                                    *)
(*   handleEvent  key := event:<chain>:<tx>:<logIndex>                     *)
(*                if Redis has key -> return ("have been handled")         *)
(*                do the work; then SET key, TTL 30 s                      *)
(*   operator     re-queues a parked event (status 'retrying'); the        *)
(*                poller applies it again from its stored payload          *)
(*                                                                         *)
(* One block = one event.  The handler's effect is abstracted to           *)
(* applied[b] := TRUE.  Backoff between attempts is timing only and is     *)
(* not modelled.  AsFound = {} is the code now.  As found:                 *)
(*   "retry"           a handler error was logged and progress saved       *)
(*   "keyAfterHandle"  the key was SET before the work                     *)
(*   "park"            no dead letters: a failing event was retried        *)
(*                     forever and held the poller up (until 2026-12-07)   *)
(*   "transientCounts" an RPC error counted as an attempt, so an outage    *)
(*                     longer than the budget parked healthy events        *)
(*                     (finding R13)                                       *)
(*   "reachedCheck"    an empty getLogs answer saved the progress although *)
(*                     the node that served it had not reached `to` (a     *)
(*                     load-balanced endpoint: head from one node, logs    *)
(*                     from a lagging one; finding S11)                    *)
(*   "typedTransient"  errors were classified by their text: a handler     *)
(*                     error whose message mentioned "timeout" / "429"     *)
(*                     was retried as transient for ever (finding S17)     *)
(*   "stallAlert"      an event that failed transiently for ever was only  *)
(*                     ever logged as a warning (finding S17)              *)
(*   "rangeFinality"   one read of a range was final: a provider that      *)
(*                     splits the header+logs batch across nodes (header   *)
(*                     from a synced node, logs from a lagging one) got an *)
(*                     incomplete answer past the S11 check, and progress  *)
(*                     was saved past the missed event for good (T12).     *)
(*                     Now there are two checkpoints: `prog` (read: events *)
(*                     applied as first seen) and `fin` (final: the range  *)
(*                     was read a second time once it was N confirmations  *)
(*                     deeper and the second answer had the same logs).    *)
(*                     A second answer that differs rewinds `prog` to      *)
(*                     `fin`: the range is read and applied again (the     *)
(*                     handlers are idempotent).  Assumption: a node that  *)
(*                     answers is less than N (EVENT_POLLER_CONFIRMATIONS) *)
(*                     blocks behind the head, so the deep second read is  *)
(*                     complete; a lag is only possible on the first read. *)
(*                                                                         *)
(* Reorg inside the confirmation window (review 4 U9, U19).  `Reorg(b)`    *)
(* replaces the log of a block that is not final yet by another version    *)
(* (`chainv[b]`: 1 -> 2): the same transaction re-mined with another log   *)
(* index (Seaport), or a transfer to another address (NFT).  The second    *)
(* read differs and the range is applied again.  Decision 11: nothing is   *)
(* retracted beyond that (an order filled stays filled, a sale stays);    *)
(* but the re-read must not make it worse:                                 *)
(*   "supersedeSale"   as found the sale row was unique per (tx, log       *)
(*                     index): the re-mined log added a SECOND sale row    *)
(*                     (`rows[b]`).  Now, once a read has applied every    *)
(*                     fill of a transaction, the sale rows of that        *)
(*                     transaction whose log index the read did not        *)
(*                     answer are deleted (the replacement exists first).  *)
(*   "resyncFirstRead" as found the re-read synced only what the NEW logs  *)
(*                     name: an address / token named only by the vanished *)
(*                     log kept a stale balance (`stale`).  Now every     *)
(*                     target a read names is stored BEFORE it is applied  *)
(*                     (`tg`, table poller_range_target) and kept until    *)
(*                     its block is final; every read of a block syncs all *)
(*                     stored targets of that block, so a re-read after a  *)
(*                     reorg (or after a crash, or after a second reorg)   *)
(*                     syncs the vanished ones too.  (A first attempt -    *)
(*                     re-sync the first read's targets when the second    *)
(*                     read differs - was refuted by TLC: a crash between  *)
(*                     the apply and the record of a read, then a reorg,   *)
(*                     left the stale holding for good; trace in           *)
(*                     verification/evidence/2026-12-08-review-fixes-4.parts/tlc/.) *)
(*   "cancelLogIndex"  (review 5 V5) as found the CANCEL row of the        *)
(*                     activity feed was written only if no row of the     *)
(*                     same order and transaction existed, whatever its    *)
(*                     log index: the re-mined cancel (another log index)  *)
(*                     wrote nothing, and the clean-up of the re-read then *)
(*                     deleted the old row - no CANCEL row was left.  Now  *)
(*                     the row of the same order and transaction is given  *)
(*                     the new log index (one row, updated in place).      *)
(*                     `CancelBlocks`: blocks whose event is a cancel.     *)
(*                                                                         *)
(* Side re-derivations (review 5 V1, "isolateReval").  Applying an event   *)
(* also re-derives open orders it does not itself change (the listings of  *)
(* a transferred / sold token).  `SideStuck`: blocks whose event reaches   *)
(* an order that can not be re-derived for now (as found: a listing whose  *)
(* counter is above its maker's threw a transient error every time; also a *)
(* row that can not be written).  As found the whole event failed          *)
(* transiently, for ever (a transient failure is never parked): the poller *)
(* stalled at that block.  Now a side re-derivation is isolated per order: *)
(* its failure is recorded where an operator sees it (`flagged`; retried   *)
(* by the next rounds, parked after the attempt limit) and the event is    *)
(* applied; only a failure to apply the event itself holds the poller.     *)
(*                                                                         *)
(* Retries of failed side re-derivations (review 6).  `side[b]`: the       *)
(* poller_dead_letter row ('order-revalidate') of block b's failed side   *)
(* re-derivation: "none", "due" (retrying), "parked", "done" (resolved).   *)
(*   "retryAfterRange" (X16) as found the retries ran at the START of     *)
(*                     every round, serially, before the event range, with *)
(*                     no row or time budget: an order whose re-derivation *)
(*                     hangs (`HungSide`: a contract whose ownerOf never   *)
(*                     answers, 3 x 10 s per call, up to 50 rows) used up  *)
(*                     the round (watchdog) and the range was never read.  *)
(*                     Now the retries run after the range, under a row    *)
(*                     and time budget, and a contract whose reads time    *)
(*                     out is skipped for a while (circuit breaker,        *)
(*                     `broken`).                                          *)
(*   "hideParkedSide"  (X18) as found an order whose side re-derivation   *)
(*                     was parked (deterministic failure, `SidePoison`)    *)
(*                     stayed offered; now it is hidden (not offerable)    *)
(*                     while parked and shown again once resolved.        *)
(*                                                                         *)
(* Unbounded side work (review 9 S1).  `SideFlood`: blocks whose event     *)
(* reaches more open listings than one round can re-derive (a maker posts  *)
(* N one-unit listings of an ERC-1155 token with different salts; one fill *)
(* or transfer re-derives all N, each a head read plus pinned eth_calls).  *)
(*   "sideBudget"      as found the event handler re-derived EVERY listing *)
(*                     of the asset in the event, with no budget: the      *)
(*                     round outran POLLER_MAX_RUN_MS, the watchdog        *)
(*                     abandoned it before progress was saved, and the     *)
(*                     next round read the same range - for ever           *)
(*                     (`FloodOverrun`).  Now the handler re-derives at    *)
(*                     most a budget (count and time) and DEFERS the rest  *)
(*                     to the persisted retry path (poller_dead_letter     *)
(*                     'order-revalidate', status retrying, no attempt     *)
(*                     counted); the event is applied and progress saved.  *)
(*   "stopInSideLoop"  as found a run abandoned by the watchdog (for any   *)
(*                     reason, `Overrun`) only stopped at its next WRITE;  *)
(*                     a re-derivation that changes nothing writes         *)
(*                     nothing, so the abandoned run went on reading while *)
(*                     the next round started (`zombies`: runs piling up). *)
(*                     Now the re-derivation loop checks the run's signal  *)
(*                     before each order (`ZombieStops`).                  *)
(*                                                                         *)
(* Deferral vs. resolution across the two pollers (review 10 T2).  The     *)
(* 'order-revalidate' row of ONE order O is keyed by the order and carries *)
(* a block: re-derive O at or past it.  The Seaport poller (its own lock)  *)
(* retries it: it takes the row's block, re-derives O at a head at or past *)
(* it, then resolves the row.  The NFT poller (ANOTHER lock) applies a     *)
(* transfer of O's token out of the maker at block 2 and, over its side    *)
(* budget, defers O at block 2 (or records a failed re-derivation of O at  *)
(* block 2) - at any moment, also between the retry's read and its         *)
(* resolution.  `DeferRace` = 1 enables this part (0: nothing of it).      *)
(*   "resolveAtRead"   as found `resolve` marked the row resolved whatever *)
(*                     its block: a deferral for block 2 written after the *)
(*                     retry read at block 1 was erased, O stayed active   *)
(*                     (fillable, in the best pointers) for good.  Now the *)
(*                     resolution is one compare-and-set statement: only   *)
(*                     while the row's block is at most the block the      *)
(*                     re-derivation was required to read at (its reads    *)
(*                     are at or past it).                                 *)
(*   "failGreatest"    as found a failure upsert (recordFailure /          *)
(*                     recordTransientFailure) kept the stored block on    *)
(*                     conflict: a failure at block 2 on a row of block 1  *)
(*                     left block 1, which the retry then resolved.  Now   *)
(*                     GREATEST(stored, new), like `defer`.                *)
(***************************************************************************)
EXTENDS Naturals

CONSTANTS
  Blocks,         \* number of blocks that carry an event, e.g. 2
  FailBudget,     \* transient handler errors (RPC down, node behind); bounded =
                  \* "the RPC endpoint recovers"
  CrashBudget,    \* process crashes
  Poison,         \* blocks whose handler fails every time until the cause is fixed
  MaxAttempts,    \* EVENT_POLLER_MAX_ATTEMPTS
  RequeueBudget,  \* how often the operator re-queues a parked event
  LagBudget,      \* how often the node that serves getLogs is behind `to`
  LooksTransient, \* poisoned blocks whose error text reads like an RPC error
                  \* ("timeout", "429"): as found they were never counted
  StallAfter,     \* EVENT_POLLER_STALL_ALERT_AFTER: transient failures of one
                  \* event after which it is reported as stalled (not parked)
  SplitBudget,    \* how often a provider splits the header+logs batch: the
                  \* header from a node that has `to`, the logs from one that
                  \* is behind (an incomplete answer passes the S11 check)
  ReorgBudget,    \* how often a block that is not final yet is replaced
                  \* (its log re-mined with another identity), U9 / U19
  SideStuck,      \* blocks whose event re-derives an order that can not be
                  \* re-derived (review 5 V1)
  CancelBlocks,   \* blocks whose event is an OrderCancelled (review 5 V5)
  HungSide,       \* SideStuck blocks whose side re-derivation hangs when
                  \* retried (review 6 X16)
  SidePoison,     \* SideStuck blocks whose side re-derivation fails
                  \* deterministically when retried (review 6 X18)
  SideFlood,      \* blocks whose event reaches more listings than a round
                  \* can re-derive (review 9 S1)
  OverrunBudget,  \* how often a round is abandoned by the watchdog for
                  \* another reason (a hung call): environment
  DeferRace,      \* 1: the deferral / resolution race of review 10 T2; 0: off
  AsFound        \* subset of the guard names below: guards as found

VARIABLES
  prog,          \* poller_progress.last_polled_block
  key,           \* key[b]: the Redis event key of block b exists
  applied,       \* ghost: the event of block b took effect in the DB
  attempts,      \* poller_dead_letter.attempts of block b's event
  parked,        \* parked[b]: status 'parked'
  requeued,      \* requeued[b]: re-queued by the operator, behind progress
  poisoned,      \* blocks whose handler still fails every time
  pc, cur,       \* poller: "idle" | "keyset" | "save", and the block in hand
  bud,
  tfails,        \* poller_dead_letter.transient_failures of block b's event
  stalled,       \* stalled[b]: reported (error log, `stalled` in the operator
                 \* view) as failing transiently for StallAfter rounds
  fin,           \* poller_progress.final_block: ranges up to it were read twice
  rd,            \* rd[b]: what the first read of block b answered, as stored
                 \* in poller_range_read ("none" | "empty" | the version of
                 \* the log it saw: 1 or 2)
  chainv,        \* chainv[b]: the version of block b's log on the chain now
                 \* (1; 2 after a reorg replaced it)
  rows,          \* rows[b]: the versions of block b's log that have a sale
                 \* row in seaport_order_history (Seaport poller, U9)
  stale,         \* <<b, v>>: the holder / token named by version v of block
                 \* b's log has a DB balance the chain no longer agrees with
                 \* (NFT poller, U19)
  tg,            \* tg[b]: the versions of block b's log whose targets are
                 \* stored in poller_range_target (written before the apply,
                 \* deleted once block b is final), U19
  flagged,       \* flagged[b]: the failed side re-derivation of block b's
                 \* event is recorded for the operator (V1)
  side,          \* side[b]: its poller_dead_letter row (review 6)
  sattempts,     \* its attempts
  hidden,        \* hidden[b]: the order it re-derives is not offerable (X18)
  broken,        \* broken[b]: the circuit breaker of its contract is open (X16)
  zombies,       \* runs abandoned by the watchdog that are still running
                 \* (review 9 S1; capped at 2 to keep the model finite)
  \* review 10 T2 (DeferRace = 1): one order O and its 'order-revalidate' row
  dq,            \* the row: [st |-> "none" | "due" | "done", b |-> its block]
  dch,           \* the chain head (O's token leaves its maker at block 2)
  nfth,          \* the NFT poller applied that transfer (and deferred O)
  rsc, rsb, rrb, \* the Seaport poller's retry of O: pc, the row's block it
                 \* took, the block its re-derivation read at
  ost,           \* O's stored state: "active" | "invalid"
  owed,          \* ghost: the highest block O was deferred / recorded for
  lostDef        \* ghost: a resolution erased a deferral for a block above
                 \* the block its re-derivation read at

oldVars == <<prog, key, applied, attempts, parked, requeued, poisoned, pc, cur, bud, tfails, stalled, fin, rd, chainv, rows, stale, tg, flagged, side, sattempts, hidden, broken, zombies>>
sideV == <<side, sattempts, hidden, broken, zombies>>
drV == <<dq, dch, nfth, rsc, rsb, rrb, ost, owed, lostDef>>
vars == <<oldVars, drV>>
Fix(f) == f \notin AsFound
Min(a, b) == IF a < b THEN a ELSE b

Init ==
  /\ prog = 0
  /\ key = [b \in 1..Blocks |-> FALSE]
  /\ applied = [b \in 1..Blocks |-> FALSE]
  /\ attempts = [b \in 1..Blocks |-> 0]
  /\ parked = [b \in 1..Blocks |-> FALSE]
  /\ requeued = [b \in 1..Blocks |-> FALSE]
  /\ poisoned = Poison
  /\ pc = "idle" /\ cur = 0
  /\ bud = [fail |-> FailBudget, crash |-> CrashBudget, requeue |-> RequeueBudget,
            lag |-> LagBudget, split |-> SplitBudget, reorg |-> ReorgBudget,
            overrun |-> OverrunBudget]
  /\ tfails = [b \in 1..Blocks |-> 0]
  /\ stalled = [b \in 1..Blocks |-> FALSE]
  /\ fin = 0
  /\ rd = [b \in 1..Blocks |-> "none"]
  /\ chainv = [b \in 1..Blocks |-> "v1"]
  /\ rows = [b \in 1..Blocks |-> {}]
  /\ stale = {}
  /\ tg = [b \in 1..Blocks |-> {}]
  /\ flagged = [b \in 1..Blocks |-> FALSE]
  /\ side = [b \in 1..Blocks |-> "none"]
  /\ sattempts = [b \in 1..Blocks |-> 0]
  /\ hidden = [b \in 1..Blocks |-> FALSE]
  /\ broken = [b \in 1..Blocks |-> FALSE]
  /\ zombies = 0
  \* T2: O was deferred at block 1 by an earlier event; its maker owns the
  \* token up to block 1
  /\ dq = IF DeferRace = 1 THEN [st |-> "due", b |-> 1] ELSE [st |-> "none", b |-> 0]
  /\ dch = IF DeferRace = 1 THEN 1 ELSE 0
  /\ nfth = FALSE /\ rsc = "idle" /\ rsb = 0 /\ rrb = 0
  /\ ost = "active" /\ lostDef = FALSE
  /\ owed = dq.b

reorgVars == <<chainv, rows, stale, tg>>

\* applying block b's log as the chain has it now: the sale row of that
\* version is written (unique per version: a repeat adds nothing), the
\* holder / token it names - now: and every stored target of block b - is
\* read from the chain
\* (a cancel row, V5: as found nothing was written when ANY row of the
\* order and transaction existed; now that row is given the log index of
\* this version - one row, updated in place)
ApplyEffects(b) ==
  /\ rows' = [rows EXCEPT ![b] =
               IF b \notin CancelBlocks THEN @ \cup {chainv[b]}
               ELSE IF Fix("cancelLogIndex") THEN {chainv[b]}
               ELSE IF @ = {} THEN {chainv[b]} ELSE @]
  /\ stale' = stale \ ({b} \X (IF Fix("resyncFirstRead") THEN tg[b] \cup {chainv[b]}
                                                        ELSE {chainv[b]}))

\* review 6: the failed side re-derivation of block b's event gets its
\* poller_dead_letter row (retrying), or keeps the one it has
\* review 9 S1: the side re-derivations of a flooding event that do not fit
\* the handler's budget are deferred to the same row (retrying)
SideRecorded(b) ==
  /\ side' = IF (b \in SideStuck \/ (b \in SideFlood /\ Fix("sideBudget")))
                /\ side[b] \in {"none", "done"}
             THEN [side EXCEPT ![b] = "due"] ELSE side
  /\ UNCHANGED <<sattempts, hidden, broken, zombies>>

\* X16: a due retry that hangs and is not cut off by a circuit breaker
HungDue == \E b \in HungSide : side[b] = "due" /\ ~broken[b]

\* a parked event is skipped; otherwise the key is checked first, a hit means
\* "have been handled"
Poll ==
  /\ pc = "idle" /\ prog < Blocks
  \* X16 as found: the retries ran first; a hung one used up the round
  /\ Fix("retryAfterRange") \/ ~HungDue
  /\ cur' = prog + 1
  \* the answer (the chain has an event in every block) is recorded for the
  \* second read (poller_range_read, written before the progress)
  \* (the version of the log the chain has now)
  /\ rd' = [rd EXCEPT ![prog + 1] = chainv[prog + 1]]
  /\ UNCHANGED fin
  /\ IF parked[prog + 1] \/ key[prog + 1]
     THEN pc' = "save" /\ UNCHANGED key                      \* skipped
     ELSE IF Fix("keyAfterHandle")
          THEN pc' = "keyset" /\ UNCHANGED key
          ELSE pc' = "keyset" /\ key' = [key EXCEPT ![prog + 1] = TRUE]  \* as found
  /\ UNCHANGED <<prog, applied, attempts, parked, requeued, poisoned, bud, tfails, stalled>>
  \* U19: the targets the read names are stored before anything is applied
  /\ tg' = [tg EXCEPT ![prog + 1] = @ \cup {chainv[prog + 1]}]
  /\ UNCHANGED <<chainv, rows, stale>>
  /\ UNCHANGED <<flagged, sideV>>

\* the handler body succeeds
Handle ==
  /\ pc = "keyset" /\ cur \notin poisoned
  \* V1: a side re-derivation that fails is isolated (recorded, flagged);
  \* as found it failed the event (SideStuckFails)
  /\ cur \in SideStuck => Fix("isolateReval")
  \* S1: as found a flooding event never finishes inside the round
  /\ cur \in SideFlood => Fix("sideBudget")
  /\ applied' = [applied EXCEPT ![cur] = TRUE]
  /\ ApplyEffects(cur)
  /\ key' = IF Fix("keyAfterHandle") THEN [key EXCEPT ![cur] = TRUE] ELSE key
  /\ pc' = "save"
  /\ flagged' = IF cur \in SideStuck THEN [flagged EXCEPT ![cur] = TRUE] ELSE flagged
  /\ SideRecorded(cur)
  /\ UNCHANGED <<prog, cur, attempts, parked, requeued, poisoned, bud, tfails, stalled, fin, rd, chainv, tg>>

\* AS FOUND (V1, "isolateReval"): the side re-derivation of an order that can
\* not be re-derived throws a transient error, every time (system
\* behaviour, not a budget): never an attempt, never parked; reported as
\* stalled.  (tfails is capped at StallAfter to keep the model finite.)
SideStuckFails ==
  /\ ~Fix("isolateReval")
  /\ pc = "keyset" /\ cur \in SideStuck /\ cur \notin poisoned
  /\ pc' = "idle" /\ cur' = 0
  /\ tfails' = [tfails EXCEPT ![cur] = Min(@ + 1, StallAfter)]
  /\ stalled' = IF Fix("stallAlert") /\ tfails[cur] + 1 >= StallAfter
                THEN [stalled EXCEPT ![cur] = TRUE] ELSE stalled
  /\ UNCHANGED <<prog, key, applied, attempts, parked, requeued, poisoned, bud, fin, rd, flagged, sideV>>
  /\ UNCHANGED reorgVars

\* AS FOUND (review 9 S1, "sideBudget"): the event re-derives every listing
\* it reaches, unbounded; the round outruns the watchdog before the progress
\* is saved (system behaviour, every time).  The abandoned run keeps going
\* (a zombie) unless the loop checks its signal.
FloodOverrun ==
  /\ ~Fix("sideBudget")
  /\ pc = "keyset" /\ cur \in SideFlood /\ cur \notin poisoned
  /\ pc' = "idle" /\ cur' = 0
  /\ zombies' = Min(zombies + 1, 2)
  /\ UNCHANGED <<prog, key, applied, attempts, parked, requeued, poisoned, bud, tfails, stalled, fin, rd, flagged>>
  /\ UNCHANGED <<side, sattempts, hidden, broken>>
  /\ UNCHANGED reorgVars

\* a round abandoned by the watchdog for another reason (environment)
Overrun ==
  /\ pc # "idle" /\ bud.overrun > 0
  /\ bud' = [bud EXCEPT !.overrun = @ - 1]
  /\ pc' = "idle" /\ cur' = 0
  /\ zombies' = Min(zombies + 1, 2)
  /\ UNCHANGED <<prog, key, applied, attempts, parked, requeued, poisoned, tfails, stalled, fin, rd, flagged>>
  /\ UNCHANGED <<side, sattempts, hidden, broken>>
  /\ UNCHANGED reorgVars

\* S1 "stopInSideLoop": an abandoned run stops at its next stop check (one
\* is made before every order it re-derives); as found only at a write
ZombieStops ==
  /\ Fix("stopInSideLoop") /\ zombies > 0
  /\ zombies' = zombies - 1
  /\ UNCHANGED <<prog, key, applied, attempts, parked, requeued, poisoned, pc, cur, bud, tfails, stalled, fin, rd, flagged>>
  /\ UNCHANGED <<side, sattempts, hidden, broken>>
  /\ UNCHANGED reorgVars

\* one failed attempt: parked when the budget is used up (the poller moves
\* on), else the block is polled again (as found "retry": skipped at once)
Fail ==
  \* as found there was no attempt counter (and an unbounded one would make
  \* the state space infinite)
  /\ attempts' = IF Fix("park") THEN [attempts EXCEPT ![cur] = @ + 1] ELSE attempts
  /\ IF Fix("park") /\ attempts[cur] + 1 >= MaxAttempts
     THEN /\ parked' = [parked EXCEPT ![cur] = TRUE]
          /\ pc' = "save" /\ UNCHANGED cur
     ELSE /\ UNCHANGED parked
          /\ pc' = IF Fix("retry") THEN "idle" ELSE "save"
          /\ cur' = IF Fix("retry") THEN 0 ELSE cur
  /\ UNCHANGED <<prog, key, applied, requeued, poisoned, tfails, stalled, fin, rd>>
  /\ UNCHANGED <<flagged, sideV>>

\* the handler of a poisoned event throws (system behaviour, every time).
\* As found ("typedTransient") an error whose text looked like an RPC error
\* was retried as transient: never an attempt, never parked.
PoisonFails ==
  /\ pc = "keyset" /\ cur \in poisoned
  /\ IF ~Fix("typedTransient") /\ cur \in LooksTransient
     THEN /\ pc' = "idle" /\ cur' = 0
          /\ UNCHANGED <<prog, key, applied, attempts, parked, requeued, poisoned, tfails, stalled>>
     ELSE Fail
  /\ UNCHANGED <<bud, fin, rd>>
  /\ UNCHANGED reorgVars
  /\ UNCHANGED <<flagged, sideV>>

\* a transient error (environment): RPC down, timeout, node behind.  Not an
\* attempt: the block is polled again after a backoff (as found,
\* "transientCounts": counted like a handler error, so it could park).
HandleFails ==
  /\ pc = "keyset" /\ cur \notin poisoned /\ bud.fail > 0
  /\ bud' = [bud EXCEPT !.fail = @ - 1]
  /\ IF Fix("transientCounts")
     THEN /\ pc' = "idle" /\ cur' = 0
          /\ tfails' = [tfails EXCEPT ![cur] = @ + 1]
          \* not parked: reported as stalled once it failed StallAfter times
          /\ stalled' = IF Fix("stallAlert") /\ tfails[cur] + 1 >= StallAfter
                        THEN [stalled EXCEPT ![cur] = TRUE] ELSE stalled
          /\ UNCHANGED <<prog, key, applied, attempts, parked, requeued, poisoned>>
     ELSE Fail /\ UNCHANGED <<tfails, stalled>>
  /\ UNCHANGED <<fin, rd>>
  /\ UNCHANGED reorgVars
  /\ UNCHANGED <<flagged, sideV>>

\* a transient error while applying a re-queued event: tried again later
RequeuedTransientFails(b) ==
  /\ requeued[b] /\ pc = "idle" /\ b \notin poisoned /\ bud.fail > 0
  /\ Fix("transientCounts")
  /\ bud' = [bud EXCEPT !.fail = @ - 1]
  /\ UNCHANGED <<prog, key, applied, attempts, parked, requeued, poisoned, pc, cur, tfails, stalled, fin, rd>>
  /\ UNCHANGED reorgVars
  /\ UNCHANGED <<flagged, sideV>>

\* saveProgress.  As found ("rangeFinality") the one checkpoint was final.
\* U9 ("supersedeSale"): the round applied the read's log of block `cur`
\* (the read named version rd[cur] and a sale row of it exists): the sale
\* rows of the same transaction with another log identity are deleted, in
\* the round, before the progress is saved.
Save ==
  /\ pc = "save"
  /\ prog' = cur
  /\ fin' = IF Fix("rangeFinality") THEN fin ELSE cur
  /\ pc' = "idle" /\ cur' = 0
  \* (V5: the clean-up does not look whether the row of the version the
  \* read answered exists - the code deletes every other log index of an
  \* applied transaction; a parked event is not applied, an empty answer
  \* names no log)
  /\ rows' = IF Fix("supersedeSale") /\ rd[cur] \in {"v1", "v2"} /\ ~parked[cur]
             THEN [rows EXCEPT ![cur] = @ \cap {rd[cur]}]
             ELSE rows
  /\ UNCHANGED <<key, applied, attempts, parked, requeued, poisoned, bud, tfails, stalled, rd, chainv, stale, tg>>
  /\ UNCHANGED <<flagged, sideV>>

\* the process dies anywhere; Redis keeps the key, Postgres keeps the rest
Crash ==
  /\ bud.crash > 0 /\ pc # "idle"
  /\ bud' = [bud EXCEPT !.crash = @ - 1]
  /\ pc' = "idle" /\ cur' = 0
  /\ UNCHANGED <<prog, key, applied, attempts, parked, requeued, poisoned, tfails, stalled, fin, rd>>
  /\ UNCHANGED reorgVars
  /\ UNCHANGED <<flagged, sideV>>

\* the node that serves getLogs has not reached `to` yet (another node of a
\* load-balanced endpoint answered the head): it answers no logs for the
\* blocks it does not have.  Now the toBlock header of the same batch is
\* missing, which is an RPC error: nothing is saved, the range is read again.
\* As found ("reachedCheck") the empty answer was saved as done.
PollLagging ==
  /\ pc = "idle" /\ prog < Blocks /\ bud.lag > 0
  /\ bud' = [bud EXCEPT !.lag = @ - 1]
  /\ IF Fix("reachedCheck")
     THEN UNCHANGED <<pc, cur, rd>>
     ELSE pc' = "save" /\ cur' = prog + 1 /\ rd' = [rd EXCEPT ![prog + 1] = "empty"]
  /\ UNCHANGED <<prog, key, applied, attempts, parked, requeued, poisoned, tfails, stalled, fin>>
  /\ UNCHANGED reorgVars
  /\ UNCHANGED <<flagged, sideV>>

\* the 30 s TTL runs out
KeyExpires(b) ==
  /\ key[b]
  /\ key' = [key EXCEPT ![b] = FALSE]
  /\ UNCHANGED <<prog, applied, attempts, parked, requeued, poisoned, pc, cur, bud, tfails, stalled, fin, rd>>
  /\ UNCHANGED reorgVars
  /\ UNCHANGED <<flagged, sideV>>

\* the operator fixes the cause of a poisoned event (e.g. a bug, a bad RPC)
CauseFixed(b) ==
  /\ b \in poisoned
  /\ poisoned' = poisoned \ {b}
  /\ UNCHANGED <<prog, key, applied, attempts, parked, requeued, pc, cur, bud, tfails, stalled, fin, rd>>
  /\ UNCHANGED reorgVars
  /\ UNCHANGED <<flagged, sideV>>

\* the operator re-queues a parked event (UPDATE ... SET status = 'retrying')
Requeue(b) ==
  /\ parked[b] /\ bud.requeue > 0
  /\ bud' = [bud EXCEPT !.requeue = @ - 1]
  /\ parked' = [parked EXCEPT ![b] = FALSE]
  /\ requeued' = [requeued EXCEPT ![b] = TRUE]
  /\ attempts' = [attempts EXCEPT ![b] = 0]
  /\ UNCHANGED <<prog, key, applied, poisoned, pc, cur, tfails, stalled, fin, rd>>
  /\ UNCHANGED reorgVars
  /\ UNCHANGED <<flagged, sideV>>

\* the poller applies a re-queued event from its payload (retryRequeued)
ApplyRequeued(b) ==
  /\ requeued[b] /\ pc = "idle" /\ b \notin poisoned
  /\ applied' = [applied EXCEPT ![b] = TRUE]
  /\ ApplyEffects(b)
  /\ flagged' = IF b \in SideStuck THEN [flagged EXCEPT ![b] = TRUE] ELSE flagged
  /\ SideRecorded(b)
  /\ requeued' = [requeued EXCEPT ![b] = FALSE]
  /\ UNCHANGED <<prog, key, attempts, parked, poisoned, pc, cur, bud, tfails, stalled, fin, rd, chainv, tg>>

RequeuedFails(b) ==
  /\ requeued[b] /\ pc = "idle" /\ b \in poisoned
  /\ attempts' = [attempts EXCEPT ![b] = @ + 1]
  /\ IF attempts[b] + 1 >= MaxAttempts
     THEN parked' = [parked EXCEPT ![b] = TRUE] /\ requeued' = [requeued EXCEPT ![b] = FALSE]
     ELSE UNCHANGED <<parked, requeued>>
  /\ UNCHANGED <<prog, key, applied, poisoned, pc, cur, bud, tfails, stalled, fin, rd>>
  /\ UNCHANGED reorgVars
  /\ UNCHANGED <<flagged, sideV>>

\* T12: a provider routes the items of one batch to different nodes: the
\* header of `to` comes from a node that has it, the logs from one that is
\* behind and answers no log for block prog + 1.  The S11 check passes; the
\* range is recorded as read with no event (rd = "empty") and progress is
\* saved past the event (also now: only the second read can tell).
PollSplit ==
  /\ pc = "idle" /\ prog < Blocks /\ bud.split > 0
  /\ bud' = [bud EXCEPT !.split = @ - 1]
  /\ pc' = "save" /\ cur' = prog + 1
  /\ rd' = [rd EXCEPT ![prog + 1] = "empty"]
  /\ UNCHANGED <<prog, key, applied, attempts, parked, requeued, poisoned, tfails, stalled, fin>>
  /\ UNCHANGED reorgVars
  /\ UNCHANGED <<flagged, sideV>>

\* U9 / U19: a reorg inside the confirmation window replaces the log of a
\* block that is not final yet (b > fin) by another version: the same
\* transaction re-mined at another log index, or a transfer to another
\* holder.  Its Redis event key (tx:logIndex) is another one.  If the old
\* version was applied, the holder / token it named now has a DB balance the
\* chain does not agree with.  Reorgs deeper than the window (b <= fin) are
\* not handled (decision 11) and not modelled.
Reorg(b) ==
  /\ bud.reorg > 0 /\ pc = "idle" /\ b > fin /\ chainv[b] = "v1"
  /\ bud' = [bud EXCEPT !.reorg = @ - 1]
  /\ chainv' = [chainv EXCEPT ![b] = "v2"]
  /\ key' = [key EXCEPT ![b] = FALSE]
  /\ stale' = IF "v1" \in rows[b] \/ applied[b] THEN stale \cup {<<b, "v1">>} ELSE stale
  /\ UNCHANGED <<prog, applied, attempts, parked, requeued, poisoned, pc, cur, tfails, stalled, fin, rd, rows, tg>>
  /\ UNCHANGED <<flagged, sideV>>

\* T12, the second read (start of a round, before the next first read): the
\* oldest range not final yet, read again once it is N confirmations deeper
\* (a complete answer, see the assumption at the top).  Same logs as the
\* first read: final.  Different, or no record of the first read: the read
\* checkpoint goes back to the final one and the range is read and applied
\* again (as found there was no second read).
Recheck ==
  /\ Fix("rangeFinality")
  /\ pc = "idle" /\ fin < prog
  /\ IF rd[fin + 1] = chainv[fin + 1]
     THEN /\ fin' = fin + 1 /\ UNCHANGED <<prog, rd>>
          \* final: its stored targets are dropped (U19)
          /\ tg' = [tg EXCEPT ![fin + 1] = {}]
     ELSE /\ prog' = fin
          /\ rd' = [b \in 1..Blocks |-> IF b > fin THEN "none" ELSE rd[b]]
          \* the stored targets stay: the re-read syncs them (U19)
          /\ UNCHANGED <<fin, tg>>
  /\ UNCHANGED <<key, applied, attempts, parked, requeued, poisoned, pc, cur, bud, tfails, stalled, chainv, rows, stale>>
  /\ UNCHANGED <<flagged, sideV>>

\* Review 6: OrderStateService.retryFailedRevalidations, between rounds
\* (now after the event range, under a row / time budget).  A retry that
\* succeeds resolves the row (the order is shown again if it was hidden);
\* a deterministic failure counts and parks the row at MaxAttempts (X18:
\* the order is hidden while parked); a hung one trips its contract's
\* circuit breaker (X16; as found there was none: HungRetry).
RetrySide(b) ==
  /\ pc = "idle" /\ side[b] = "due" /\ ~broken[b]
  /\ IF b \in HungSide
     THEN /\ Fix("retryAfterRange")
          /\ broken' = [broken EXCEPT ![b] = TRUE]
          /\ UNCHANGED <<side, sattempts, hidden>>
     ELSE IF b \in SidePoison
     THEN /\ sattempts' = [sattempts EXCEPT ![b] = Min(@ + 1, MaxAttempts)]
          /\ IF sattempts[b] + 1 >= MaxAttempts
             THEN /\ side' = [side EXCEPT ![b] = "parked"]
                  /\ hidden' = IF Fix("hideParkedSide") THEN [hidden EXCEPT ![b] = TRUE] ELSE hidden
             ELSE UNCHANGED <<side, hidden>>
          /\ UNCHANGED broken
     ELSE /\ side' = [side EXCEPT ![b] = "done"]
          /\ hidden' = [hidden EXCEPT ![b] = FALSE]
          /\ UNCHANGED <<sattempts, broken>>
  /\ UNCHANGED <<prog, key, applied, attempts, parked, requeued, poisoned, pc, cur, bud, tfails, stalled, fin, rd, flagged, zombies>>
  /\ UNCHANGED reorgVars

\* as found (X16): the round runs the hung retry and is abandoned by the
\* watchdog before it reads the range (nothing changes)
HungRetry ==
  /\ ~Fix("retryAfterRange") /\ pc = "idle" /\ HungDue
  /\ UNCHANGED vars

\* the operator fixes the cause of a parked side re-derivation and
\* re-queues it; the retry then succeeds: resolved, shown again
SideFixed(b) ==
  /\ side[b] = "parked"
  /\ side' = [side EXCEPT ![b] = "done"]
  /\ hidden' = [hidden EXCEPT ![b] = FALSE]
  /\ sattempts' = [sattempts EXCEPT ![b] = 0]
  /\ UNCHANGED <<prog, key, applied, attempts, parked, requeued, poisoned, pc, cur, bud, tfails, stalled, fin, rd, flagged, broken, zombies>>
  /\ UNCHANGED reorgVars

\* ---- review 10 T2: deferral vs. resolution (DeferRace = 1) ----------------
Max2(a, b) == IF a > b THEN a ELSE b

\* the transfer of O's token out of its maker is mined at block 2
DRMine ==
  /\ DeferRace = 1 /\ dch < 2
  /\ dch' = 2
  /\ UNCHANGED <<dq, nfth, rsc, rsb, rrb, ost, owed, lostDef>>

\* the NFT poller (lock nft-poller) applies the transfer; O is over its side
\* budget: deferred at block 2 (`defer`: GREATEST) - or its re-derivation
\* fails and is recorded at block 2 (`recordFailure`; as found the stored
\* block was kept on conflict)
DRNftSide ==
  /\ DeferRace = 1 /\ dch = 2 /\ ~nfth
  /\ nfth' = TRUE
  /\ \E how \in {"defer", "fail"} :
       dq' = [st |-> "due",
              b  |-> IF how = "defer" \/ Fix("failGreatest") THEN Max2(dq.b, 2) ELSE dq.b]
  /\ owed' = Max2(owed, 2)
  /\ UNCHANGED <<dch, rsc, rsb, rrb, ost, lostDef>>

\* the Seaport poller (lock seaport-poller) retries O: takes the row's block
DRRetryStart ==
  /\ DeferRace = 1 /\ rsc = "idle" /\ dq.st = "due"
  /\ rsc' = "read" /\ rsb' = dq.b
  /\ UNCHANGED <<dq, dch, nfth, rrb, ost, owed, lostDef>>

\* ... re-derives O at a head at or past that block (the maker owns the
\* token below block 2) ...
DRRetryRead ==
  /\ rsc = "read" /\ dch >= rsb
  /\ rrb' = dch
  /\ ost' = IF dch >= 2 THEN "invalid" ELSE ost
  /\ rsc' = "resolve"
  /\ UNCHANGED <<dq, dch, nfth, rsb, owed, lostDef>>

\* ... and resolves the row: now only while its block is at most the block
\* the re-derivation was required to read at (compare-and-set)
DRRetryResolve ==
  /\ rsc = "resolve"
  /\ IF ~Fix("resolveAtRead") \/ dq.b <= rsb
     THEN /\ dq' = [dq EXCEPT !.st = "done"]
          /\ lostDef' = (lostDef \/ owed > rrb)
     ELSE UNCHANGED <<dq, lostDef>>
  /\ rsc' = "idle"
  /\ UNCHANGED <<dch, nfth, rsb, rrb, ost, owed>>

DRSys == DRMine \/ DRNftSide \/ DRRetryStart \/ DRRetryRead \/ DRRetryResolve

Done == prog = Blocks /\ fin = Blocks /\ pc = "idle" /\ UNCHANGED vars

Sys  == (( Poll \/ Handle \/ PoisonFails \/ Save \/ Recheck \/ SideStuckFails
          \/ FloodOverrun \/ ZombieStops
          \/ (\E b \in 1..Blocks : ApplyRequeued(b) \/ RequeuedFails(b) \/ RetrySide(b)))
         /\ UNCHANGED drV)
        \/ (DRSys /\ UNCHANGED oldVars)
Env  == ( HandleFails \/ Crash \/ PollLagging \/ PollSplit \/ HungRetry \/ Overrun
        \/ (\E b \in 1..Blocks : SideFixed(b))
        \/ (\E b \in 1..Blocks : KeyExpires(b) \/ CauseFixed(b) \/ Requeue(b)
                                \/ RequeuedTransientFails(b) \/ Reorg(b)))
        /\ UNCHANGED drV
Next == Sys \/ Env \/ Done

Spec     == Init /\ [][Next]_vars
FairSpec == Spec /\ WF_vars(Sys)

-----------------------------------------------------------------------------
TypeOK ==
  /\ prog \in 0..Blocks /\ cur \in 0..Blocks
  /\ pc \in {"idle", "keyset", "save"}
  /\ key \in [1..Blocks -> BOOLEAN] /\ applied \in [1..Blocks -> BOOLEAN]
  /\ parked \in [1..Blocks -> BOOLEAN] /\ requeued \in [1..Blocks -> BOOLEAN]
  /\ attempts \in [1..Blocks -> Nat]
  /\ poisoned \subseteq 1..Blocks
  /\ tfails \in [1..Blocks -> Nat] /\ stalled \in [1..Blocks -> BOOLEAN]
  /\ fin \in 0..Blocks /\ rd \in [1..Blocks -> {"none", "empty", "v1", "v2"}]
  /\ chainv \in [1..Blocks -> {"v1", "v2"}]
  /\ rows \in [1..Blocks -> SUBSET {"v1", "v2"}]
  /\ stale \subseteq (1..Blocks) \X {"v1", "v2"}
  /\ flagged \in [1..Blocks -> BOOLEAN]
  /\ side \in [1..Blocks -> {"none", "due", "parked", "done"}]
  /\ sattempts \in [1..Blocks -> 0..MaxAttempts]
  /\ hidden \in [1..Blocks -> BOOLEAN] /\ broken \in [1..Blocks -> BOOLEAN]
  /\ zombies \in 0..2
  /\ dq \in [st : {"none", "due", "done"}, b : 0..2] /\ dch \in 0..2
  /\ nfth \in BOOLEAN /\ rsc \in {"idle", "read", "resolve"}
  /\ rsb \in 0..2 /\ rrb \in 0..2 /\ ost \in {"active", "invalid"} /\ lostDef \in BOOLEAN
  /\ owed \in 0..2

\* nothing left to do: every range read and final, no round in progress
Quiescent == prog = Blocks /\ fin = Blocks /\ pc = "idle"

\* U9 a sale that was recorded is never lost by the clean-up: an applied
\* fill always has a sale row
S9a_SaleRowNeverLost == \A b \in 1..Blocks : applied[b] => rows[b] # {}

\* U9 once the poller is done, every fill has exactly the sale row of the
\* log the chain has now: a re-mined transaction (another log index) did not
\* add a second one.  (In between, a crash may leave both for a round.)
S9_OneSaleRowPerFill_Quiescent ==
  Quiescent => \A b \in 1..Blocks : applied[b] => rows[b] = {chainv[b]}

\* U19 once the poller is done, no holder / token named by a log that a
\* reorg inside the confirmation window replaced keeps a stale balance
S10_NoStaleHolding_Quiescent == Quiescent => stale = {}

\* An event is in the dead-letter table, visible to the operator.
InDeadLetters(b) == parked[b] \/ requeued[b]

\* S7 (before dead letters): progress never advances past a block whose
\* event was not applied.  Holds as long as nothing is parked.
S7_ProgressOnlyPastApplied == \A b \in 1..prog : applied[b]

\* S7 now: progress never advances past a block whose event was neither
\* applied nor recorded in the dead letters.
S7_ProgressOnlyPastAppliedOrParked ==
  \A b \in 1..prog : applied[b] \/ InDeadLetters(b)

\* S7f (T12) the FINAL checkpoint never passes a block whose event was
\* neither applied nor in the dead letters, also when a provider split a
\* batch and a lagging node's incomplete answer passed the first read.
\* (Under PollerProgress.split*.cfg the read checkpoint `prog` may, for a
\* while, so S7 is stated there for `fin`.)
S7f_FinalOnlyPastAppliedOrParked ==
  \A b \in 1..fin : applied[b] \/ InDeadLetters(b)

\* the final checkpoint is never ahead of the read checkpoint
S7g_FinalNotAheadOfRead == fin <= prog

\* An event is parked only after MaxAttempts failed attempts.
S7b_ParkedOnlyAfterBudget == \A b \in 1..Blocks : parked[b] => attempts[b] >= MaxAttempts

\* S7c only a deterministic failure parks: an event whose handler never
\* failed by itself (not poisoned) is never parked, however long the RPC
\* endpoint was down (finding R13)
S7c_OnlyDeterministicFailuresPark == \A b \in 1..Blocks : parked[b] => b \in Poison

\* S7d an event that keeps failing transiently is not parked (S7c) but is
\* reported: once it failed StallAfter times it is flagged as stalled
\* (error log every round, `stalled` in the operator view) - finding S17
S7d_TransientStallIsReported ==
  \A b \in 1..Blocks : tfails[b] >= StallAfter => stalled[b]

\* L1 (before dead letters): every event is eventually applied.
L_EveryEventApplied == <>[](\A b \in 1..Blocks : applied[b])

\* L1 now: every event is eventually applied or parked (and then visible).
L_EveryEventAppliedOrParked == <>[](\A b \in 1..Blocks : applied[b] \/ parked[b])

\* L1 for transient failures: an event whose failures are only transient is
\* eventually applied, provided the RPC endpoint recovers (FailBudget is
\* finite)
L_TransientOnlyIsApplied == \A b \in 1..Blocks : b \notin Poison => <>applied[b]

\* the poller is never held up for good: it reaches the head
L_PollerReachesHead == <>[](prog = Blocks)

\* V1: an event whose side re-derivation failed is applied and the failure
\* is visible to the operator (recorded, retried, parked after the limit)
S7h_SideFailureRecorded ==
  \A b \in 1..Blocks : (applied[b] /\ b \in SideStuck) => flagged[b]

\* V1 (liveness): one order that can not be re-derived never stalls the
\* poller: every event, also the one that reaches that order, is applied
L_SideStuckDoesNotStall == <>[](prog = Blocks /\ \A b \in SideStuck : applied[b])

\* T12: the final checkpoint reaches the head too (a range that keeps
\* differing would hold it up; with a bounded SplitBudget it does not)
L_FinalReachesHead == <>[](fin = Blocks)

\* a re-queued event whose cause was fixed is eventually applied
L_RequeuedIsApplied ==
  \A b \in 1..Blocks : (requeued[b] /\ b \notin poisoned) ~> applied[b]

\* U9 / U19 after a reorg inside the window: eventually one sale row per
\* fill, of the log the chain has, and no stale holding
L_OneSaleRowPerFill == <>[](\A b \in 1..Blocks : applied[b] => rows[b] = {chainv[b]})
L_NoStaleHolding == <>[](stale = {})

\* Review 6 X18: an order whose side re-derivation is parked is not
\* offered while it is parked, and is offered again once it is resolved
S7i_ParkedSideHidden == \A b \in 1..Blocks : side[b] = "parked" => hidden[b]
S7j_HiddenOnlyWhileParked == \A b \in 1..Blocks : hidden[b] => side[b] = "parked"

\* Review 6 X16: a side re-derivation that hangs never holds the poller up
\* (L_PollerReachesHead), and every other due one is resolved or parked
L_SideRetriesSettle ==
  \A b \in SideStuck \ HungSide : side[b] = "due" ~> side[b] \in {"done", "parked"}

\* Review 9 S1 (liveness): no set of stored orders can stop poller progress:
\* an event that reaches more listings than a round can re-derive is applied
\* and the poller reaches the head (L_PollerReachesHead), and every
\* re-derivation it deferred is eventually done by the retry path
L_SideFloodSettles ==
  \A b \in SideFlood \ (SideStuck \cup HungSide \cup SidePoison) :
    <>(applied[b] /\ side[b] = "done")

\* Review 9 S1: a run the watchdog abandoned eventually stops (it does not
\* keep reading next to the rounds that follow)
L_AbandonedRunsStop == <>[](zombies = 0)

\* Review 9 S1 (safety): a flooding event is applied only together with the
\* record of its deferred re-derivations (never silently dropped)
S7k_DeferredSideRecorded ==
  \A b \in SideFlood : applied[b] => side[b] # "none"

\* Review 10 T2 (S62): a deferral (or recorded failure) for block B is
\* never removed by a resolution based on a read at a block below B
S7l_DeferralNotErased == ~lostDef

\* Review 10 T2 (liveness): every deferral is eventually re-derived at a
\* block at or past its own and resolved; O, whose maker no longer owns the
\* token, ends invalid (not fillable)
L_DeferralRederived ==
  DeferRace = 1 => <>[](dq.st = "done" /\ rrb >= dq.b /\ ost = "invalid")

=============================================================================
