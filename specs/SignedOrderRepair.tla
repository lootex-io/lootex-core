-------------------------- MODULE SignedOrderRepair --------------------------
(***************************************************************************)
(* The start-up repair of the signed item order (review 6 X7; review 7    *)
(* Y2 / Y5): apps/server/src/core/order-shape/signed-order-repair.ts,     *)
(* run by OrderShapeSweepService at every start of the API, on every      *)
(* replica.                                                               *)
(*                                                                         *)
(* An order stored before 202612070004 has items without `item_index`:    *)
(* the order in which the maker signed them is unknown, and Seaport's     *)
(* order hash depends on it.  The repair tries the orders of its items    *)
(* until the stored parameters hash to the stored order hash:             *)
(*   recoverable   -> item_index written, log row 'matched'               *)
(*   unrecoverable -> log row 'no-match' / 'unhashable'; when the order is *)
(*                    open it is invalidated - unless more than            *)
(*                    ORDER_SHAPE_SWEEP_MAX_SHARE of the open orders would *)
(*                    be (the share-abort: nothing is invalidated)         *)
(* Each order's scan is one transaction (item_index + log row).  Between  *)
(* any two steps the process may crash and start again (`Crash`), and two *)
(* replicas may run the step at the same time (their job lock expired, or *)
(* as found: no lock at all).                                              *)
(*                                                                         *)
(* What the API does with such an order meanwhile: `Offered(o)` (rankings, *)
(* listings shown as buyable: core/dao/offerable-order.ts) and `Served(o)` *)
(* (the order's parameters handed to a buyer for fulfilment).              *)
(*                                                                         *)
(* AsFound = {} is the code now.  Members put one guard back as found     *)
(* (review 7):                                                             *)
(*   "logDriven"      Y2: the orders to invalidate were the in-memory     *)
(*                    problems of THIS run, invalidated after the loop;   *)
(*                    the log rows were committed per order, and the next *)
(*                    start skipped every order with a log row (NOT       *)
(*                    EXISTS).  A crash between the two left an           *)
(*                    unrecoverable order open for good.  Now the         *)
(*                    candidates are read from the log on every start     *)
(*                    (outcome <> 'matched' AND still open).               *)
(*   "offerNeedsIndex" Y2: the offerable definition did not look at       *)
(*                    item_index: during the first-boot repair (it runs   *)
(*                    in the background while the API serves), and for    *)
(*                    every unrecoverable order left open (crash, share-  *)
(*                    abort), the order was offered.                      *)
(*   "serveNeedsIndex" Y2: the fulfilment data of such an order was        *)
(*                    served with its items in row order (the buyer's fill *)
(*                    reverts).                                            *)
(*   "conflictSafe"   Y5: the log row was a plain INSERT: a second replica *)
(*                    scanning the same order hit the primary key, its    *)
(*                    whole step aborted and its problems were never      *)
(*                    invalidated.  Now ON CONFLICT DO NOTHING.            *)
(*                                                                         *)
(* Review 8 Z5 / class rule A4 (WithLock = TRUE): the step runs under its  *)
(* job lock (runExclusive, TTL 60 s).  A process that crashes mid-step     *)
(* leaves the lock behind until its TTL runs out (`Expire`); taking the   *)
(* lock can fail because the state Redis failed (`RedisDown`); a search   *)
(* can hit its time box (`deferred`: no log row, no item_index).  Each    *)
(* start needs a completed run (`need[p]`): a run that started after p's  *)
(* start and ended with no order deferred (`covers`).                      *)
(*   "retryOnTimer"   Z5: a start that found the lock held (or could not   *)
(*                    take it: Redis error, logged the same way) skipped  *)
(*                    the step - repair, hash check, sweep - until the    *)
(*                    next process start.  Now it stays pending and       *)
(*                    retries on a timer until a covering run completed   *)
(*                    (core/startup-jobs, table startup_job).              *)
(*   "retryDeferred"  Z5: a deferred order was looked at again only at    *)
(*                    the next process start.  Now the run counts as      *)
(*                    complete only when no order is deferred; the job    *)
(*                    retries (order_signed_item_deferral: attempts, an   *)
(*                    alert after N).                                      *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS
  Orders,        \* legacy orders (items without item_index), e.g. {"r", "u"}
  Recoverable,   \* the subset whose stored parameters match some item order
  Replicas,      \* API replicas running the start-up step
  StartBudget,   \* process starts per replica (a crash needs a new start)
  CrashBudget,   \* crashes in all
  ShareAbort,    \* BOOLEAN: the unrecoverable share exceeds the limit
  WithLock,      \* BOOLEAN: Z5 - the job lock, its TTL and the retry are modelled
  RedisBudget,   \* how often the state Redis fails (lock can not be taken)
  DeferBudget,   \* how often a recoverable order's search hits its time box
  AsFound

VARIABLES
  idx,       \* idx[o]: every item of o has item_index
  status,    \* status[o]: "open" | "invalidated"
  logRow,    \* logRow[o]: "none" | "matched" | "nomatch" (order_signed_item_repair)
  pc,        \* pc[p]: "idle" | "scan" | "inval" | "done"
  todo,      \* todo[p]: orders p's scan still has to look at
  problems,  \* problems[p]: unrecoverable orders found by p's current run (memory)
  aborted,   \* ghost: a replica's step was aborted by the other's log row
  bud,
  lock,      \* Z5: the job lock's holder (the replica whose token it holds) or "none"
  redis,     \* Z5: "up" | "down" (the state store the lock lives in)
  need,      \* Z5: need[p] - p's start still waits for a completed run
  covers,    \* Z5: covers[p] - the starts p's current run completes
  deferred   \* Z5: orders whose search hit its time box and that are still unindexed

vars == <<idx, status, logRow, pc, todo, problems, aborted, bud, lock, redis, need, covers, deferred>>
None == "none"
Fix(f) == f \notin AsFound

Unrecoverable == Orders \ Recoverable

\* what the API shows as buyable / hands out for filling
Offered(o) == status[o] = "open" /\ (Fix("offerNeedsIndex") => idx[o])
Served(o)  == status[o] = "open" /\ (Fix("serveNeedsIndex") => idx[o])

Init ==
  /\ idx = [o \in Orders |-> FALSE]
  /\ status = [o \in Orders |-> "open"]
  /\ logRow = [o \in Orders |-> "none"]
  /\ pc = [p \in Replicas |-> "idle"]
  /\ todo = [p \in Replicas |-> {}]
  /\ problems = [p \in Replicas |-> {}]
  /\ aborted = FALSE
  /\ bud = [start |-> [p \in Replicas |-> StartBudget], crash |-> CrashBudget,
            redis |-> RedisBudget, defer |-> DeferBudget]
  /\ lock = None
  /\ redis = "up"
  /\ need = [p \in Replicas |-> FALSE]
  /\ covers = [p \in Replicas |-> {}]
  /\ deferred = {}

ScanSet == {o \in Orders : ~idx[o] /\ logRow[o] = "none"}

\* the API starts: the repair selects the orders it will look at
\* (as found and now: items without item_index and no log row yet)
Start(p) ==
  /\ pc[p] = "idle"
  /\ bud.start[p] > 0
  /\ bud' = [bud EXCEPT !.start[p] = @ - 1]
  /\ IF WithLock
     THEN \* Z5: the start needs a completed run; first the job lock
          /\ pc' = [pc EXCEPT ![p] = "wait"]
          /\ need' = [need EXCEPT ![p] = TRUE]
          /\ UNCHANGED <<todo, problems, covers>>
     ELSE /\ pc' = [pc EXCEPT ![p] = "scan"]
          /\ todo' = [todo EXCEPT ![p] = ScanSet]
          /\ problems' = [problems EXCEPT ![p] = {}]
          /\ UNCHANGED <<need, covers>>
  /\ UNCHANGED <<idx, status, logRow, aborted, lock, redis, deferred>>

\* Z5: SET job-lock NX EX: free and the state store answers
Acquire(p) ==
  /\ WithLock /\ pc[p] = "wait" /\ need[p]
  /\ redis = "up" /\ lock = None
  /\ lock' = p
  /\ pc' = [pc EXCEPT ![p] = "scan"]
  /\ todo' = [todo EXCEPT ![p] = ScanSet]
  /\ problems' = [problems EXCEPT ![p] = {}]
  /\ covers' = [covers EXCEPT ![p] = {q \in Replicas : need[q]}]
  /\ UNCHANGED <<idx, status, logRow, aborted, bud, redis, need, deferred>>

\* Z5: the lock is held (another replica's run, or a crashed run's lock
\* that has not expired yet) or can not be taken (Redis error).  As found
\* ("retryOnTimer") the step was skipped until the next process start.
\* Now nothing happens: the job stays pending and `Acquire` is tried again
\* on the next tick of its timer.
Skip(p) ==
  /\ WithLock /\ ~Fix("retryOnTimer")
  /\ pc[p] = "wait" /\ need[p]
  /\ (lock # None \/ redis = "down")
  /\ pc' = [pc EXCEPT ![p] = "done"]
  /\ UNCHANGED <<idx, status, logRow, todo, problems, aborted, bud, lock, redis, need, covers, deferred>>

\* Z5: another replica's run completed this start's step: nothing left to do
Satisfied(p) ==
  /\ WithLock /\ pc[p] = "wait" /\ ~need[p]
  /\ pc' = [pc EXCEPT ![p] = "done"]
  /\ UNCHANGED <<idx, status, logRow, todo, problems, aborted, bud, lock, redis, need, covers, deferred>>

\* Z5: the TTL of a lock whose holder is not running any more runs out
\* (a running holder renews it: JobLock.tla covers losing it while running)
Expire ==
  /\ lock # None /\ pc[lock] \notin {"scan", "inval"}
  /\ lock' = None
  /\ UNCHANGED <<idx, status, logRow, pc, todo, problems, aborted, bud, redis, need, covers, deferred>>

RedisDown ==
  /\ redis = "up" /\ bud.redis > 0
  /\ redis' = "down"
  /\ bud' = [bud EXCEPT !.redis = @ - 1]
  /\ UNCHANGED <<idx, status, logRow, pc, todo, problems, aborted, lock, need, covers, deferred>>

RedisUp ==
  /\ redis = "down"
  /\ redis' = "up"
  /\ UNCHANGED <<idx, status, logRow, pc, todo, problems, aborted, bud, lock, need, covers, deferred>>

\* one order, one transaction: item_index (if recoverable) + its log row
Scan(p, o) ==
  /\ pc[p] = "scan"
  /\ o \in todo[p]
  /\ IF logRow[o] # "none" /\ ~Fix("conflictSafe")
     THEN \* primary key violation: the transaction and the whole step fail
          /\ pc' = [pc EXCEPT ![p] = "done"]
          /\ todo' = [todo EXCEPT ![p] = {}]
          /\ aborted' = TRUE
          /\ UNCHANGED <<idx, logRow, problems, deferred>>
     ELSE /\ todo' = [todo EXCEPT ![p] = @ \ {o}]
          /\ IF o \in Recoverable
             THEN /\ idx' = [idx EXCEPT ![o] = TRUE]
                  /\ logRow' = [logRow EXCEPT ![o] = IF @ = "none" THEN "matched" ELSE @]
                  /\ deferred' = deferred \ {o}
                  /\ UNCHANGED problems
             ELSE /\ logRow' = [logRow EXCEPT ![o] = IF @ = "none" THEN "nomatch" ELSE @]
                  /\ problems' = [problems EXCEPT ![p] = @ \cup {o}]
                  /\ UNCHANGED <<idx, deferred>>
          /\ UNCHANGED <<pc, aborted>>
  /\ UNCHANGED <<status, bud, lock, redis, need, covers>>

\* Z5 / review 7 Y7: the search of a recoverable order hits its time box:
\* no log row, no item_index (not offered meanwhile)
Defer(p, o) ==
  /\ pc[p] = "scan" /\ o \in todo[p] /\ o \in Recoverable
  /\ bud.defer > 0
  /\ bud' = [bud EXCEPT !.defer = @ - 1]
  /\ todo' = [todo EXCEPT ![p] = @ \ {o}]
  /\ deferred' = deferred \cup {o}
  /\ UNCHANGED <<idx, status, logRow, pc, problems, aborted, lock, redis, need, covers>>

ScanDone(p) ==
  /\ pc[p] = "scan"
  /\ todo[p] = {}
  /\ pc' = [pc EXCEPT ![p] = "inval"]
  /\ UNCHANGED <<idx, status, logRow, todo, problems, aborted, bud, lock, redis, need, covers, deferred>>

\* after the loop: the candidates, the share check, the invalidation
Candidates(p) ==
  IF Fix("logDriven")
  THEN {o \in Orders : logRow[o] = "nomatch" /\ status[o] = "open"}
  ELSE {o \in problems[p] : status[o] = "open"}

\* the end of the run (with the lock: released).  Z5: a run with an order
\* still deferred is not complete - the job retries (pending again); as
\* found ("retryDeferred") the start counted as done.
Incomplete == Fix("retryDeferred") /\ deferred # {}

Invalidate(p) ==
  /\ pc[p] = "inval"
  /\ status' = IF ShareAbort THEN status
               ELSE [o \in Orders |-> IF o \in Candidates(p) THEN "invalidated" ELSE status[o]]
  /\ IF WithLock /\ Incomplete
     THEN /\ pc' = [pc EXCEPT ![p] = "wait"]
          /\ UNCHANGED need
     ELSE /\ pc' = [pc EXCEPT ![p] = "done"]
          /\ need' = [q \in Replicas |-> IF q \in covers[p] \/ q = p THEN FALSE ELSE need[q]]
  /\ lock' = IF lock = p THEN None ELSE lock
  /\ covers' = [covers EXCEPT ![p] = {}]
  /\ UNCHANGED <<idx, logRow, todo, problems, aborted, bud, redis, deferred>>

\* the process stops anywhere (deploy, OOM, kill); committed rows stay
\* (Z5: its job lock stays behind until the TTL runs out; the start's need
\* goes with the process - its restart has its own)
Crash(p) ==
  /\ pc[p] \in {"scan", "inval"}
  /\ bud.crash > 0
  /\ pc' = [pc EXCEPT ![p] = "idle"]
  /\ todo' = [todo EXCEPT ![p] = {}]
  /\ problems' = [problems EXCEPT ![p] = {}]
  /\ bud' = [bud EXCEPT !.crash = @ - 1]
  /\ need' = [need EXCEPT ![p] = FALSE]
  /\ covers' = [covers EXCEPT ![p] = {}]
  /\ UNCHANGED <<idx, status, logRow, aborted, lock, redis, deferred>>

\* a finished replica is restarted later (a deploy): runs the step again
Restart(p) ==
  /\ pc[p] = "done"
  /\ bud.start[p] > 0
  /\ pc' = [pc EXCEPT ![p] = "idle"]
  /\ UNCHANGED <<idx, status, logRow, todo, problems, aborted, bud, lock, redis, need, covers, deferred>>

Next ==
  \/ \E p \in Replicas :
       \/ Start(p) \/ ScanDone(p) \/ Invalidate(p) \/ Crash(p) \/ Restart(p)
       \/ Acquire(p) \/ Skip(p) \/ Satisfied(p)
       \/ \E o \in Orders : Scan(p, o) \/ Defer(p, o)
  \/ Expire \/ RedisDown \/ RedisUp

Spec == Init /\ [][Next]_vars

\* every replica that can start eventually does, and every step it begins
\* runs to its end unless it crashes (crashes are bounded).  Z5: a lock
\* whose holder died expires (TTL), Redis comes back, and the timer of a
\* pending job keeps trying (strong fairness: the lock may be taken by
\* another replica in between)
FairSpec == Spec /\ WF_vars(Expire) /\ WF_vars(RedisUp)
            /\ \A p \in Replicas :
              /\ WF_vars(Start(p)) /\ WF_vars(ScanDone(p)) /\ WF_vars(Invalidate(p))
              /\ SF_vars(Acquire(p)) /\ WF_vars(Skip(p)) /\ WF_vars(Satisfied(p))
              /\ \A o \in Orders : WF_vars(Scan(p, o))

-----------------------------------------------------------------------------
TypeOK ==
  /\ idx \in [Orders -> BOOLEAN]
  /\ status \in [Orders -> {"open", "invalidated"}]
  /\ logRow \in [Orders -> {"none", "matched", "nomatch"}]
  /\ pc \in [Replicas -> {"idle", "wait", "scan", "inval", "done"}]
  /\ lock \in Replicas \cup {None}
  /\ redis \in {"up", "down"}
  /\ need \in [Replicas -> BOOLEAN]
  /\ deferred \subseteq Recoverable

\* R1 (Y2): an order whose signed item order is unknown is never offered
R1_NeverOfferedUnindexed == \A o \in Orders : Offered(o) => idx[o]
\* R2 (Y2): ... and its parameters are never served for fulfilment
R2_NeverServedUnindexed == \A o \in Orders : Served(o) => idx[o]
\* R3: only an unrecoverable order is ever invalidated by the repair
R3_OnlyUnrecoverableInvalidated ==
  \A o \in Orders : status[o] = "invalidated" => o \in Unrecoverable
\* R4 (Y5): one replica's step never aborts because of the other's
R4_NoStepAborted == ~aborted

\* R5 (Z5, class rule A4): a start-up step is never skipped for good - a
\* process whose step has not completed is still pending (it retries), or
\* a run that will complete it is under way
R5_StepNeverSkipped ==
  \A p \in Replicas : pc[p] = "done" => ~need[p]

\* L1 (Y2): every unrecoverable order is eventually invalidated across
\* crashes and restarts - unless the share-abort holds (then R1 / R2 keep
\* it out of sight and the log row tells the operator)
L1_UnrecoverableEventuallyClosed ==
  ~ShareAbort => <>[](\A o \in Unrecoverable : status[o] = "invalidated")
\* L2: every recoverable order eventually gets its item_index (and is offered)
L2_RecoverableEventuallyIndexed == <>[](\A o \in Recoverable : idx[o])
\* L3 (Z5, A4): every start's step eventually completes - across a crash
\* mid-step that leaves the lock behind, a restart within its TTL, a Redis
\* error on taking the lock and a deferred order - without a further start
L3_StepEventuallyCompletes == \A p \in Replicas : need[p] ~> ~need[p]
=============================================================================
