------------------------------ MODULE JobLock ------------------------------
(***************************************************************************)
(* The job lock of apps/server/src/common/utils/run-exclusive.ts (T9,      *)
(* review 3; U18, review 4): every @Cron / setInterval job of tasks/** and *)
(* microservice/** runs under it, one run at a time across replicas.       *)
(*                                                                         *)
(*   start    SET job-lock:<name> <random token> NX EX ttl                 *)
(*   renew    every ttl/3: compare-and-EXPIRE (Lua); not ours -> the run   *)
(*            is told to stop (AbortSignal, run.check())                   *)
(*   watchdog a run still going after maxRun (N x ttl) is told to stop,    *)
(*            its lock is no longer renewed but released (compare-and-DEL) *)
(*            and the job is free to run again; the abandoned body keeps   *)
(*            its aborted signal (U18)                                     *)
(*   write    a job writes a checkpoint / a rewind only after run.check()  *)
(*   finish   compare-and-DEL (Lua): only a lock that holds our token      *)
(*                                                                         *)
(* The lock can still be lost while its holder runs: the holder stalls     *)
(* longer than the TTL (event loop blocked, GC, Redis slow), or, as found, *)
(* the job simply ran longer than the TTL (there was no renewal).  That is *)
(* `Expire`, bounded by ExpireBudget.  A run can also hang (an RPC call    *)
(* that never returns): `Hang`, bounded by HangBudget; it may come back    *)
(* (`Resume`) or not.  AsFound = {} is the code now:                       *)
(*   "ownerToken"       the lock was a bare SET NX EX deleted with a plain *)
(*                      DEL: a run whose lock had expired deleted the lock *)
(*                      of the replica that had taken over, so a third one *)
(*                      started.                                           *)
(*   "watchdog"         (U18) no maximum run time: a hung run renewed its  *)
(*                      lock for ever and the job never ran again on any   *)
(*                      replica.                                           *)
(*   "checkBeforeWrite" (U18) the pollers' second read wrote its rewind /  *)
(*                      finalisation without run.check(): a run that had  *)
(*                      been told to stop still moved the checkpoint.      *)
(*   "abortInHandlers"  (review 5 V9) only checkpoint writes called        *)
(*                      run.check(): a run told to stop (lock lost, or     *)
(*                      abandoned by the watchdog) went on applying events *)
(*                      - order states, history rows, owners - next to the *)
(*                      run that replaced it.  Now every write of a        *)
(*                      handler checks the run's signal first              *)
(*                      (`assertRunActive`, an AsyncLocalStorage of the    *)
(*                      run): the abandoned run stops at its next write.   *)
(* Renewal timing is not modelled (no clocks); that a run longer than its  *)
(* TTL keeps its lock, that a lost lock aborts the run and that the        *)
(* watchdog fires is tested against a real Redis (run-exclusive.dbtest.ts) *)
(* and with fake timers (run-exclusive.spec.ts).                           *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS
  Procs,          \* replicas that run the job, e.g. {"a", "b", "c"}
  ExpireBudget,   \* how often a holder loses its lock while running
  HangBudget,     \* how often a run hangs
  AsFound

VARIABLES
  pc,        \* pc[p]: "idle" | "run" | "hung" | "done"
  lock,      \* the Redis key: the holder's token (= its name) or "none"
  lost,      \* ghost: lost[p] - p's lock went away while p was running
  aborted,   \* aborted[p]: the signal of p's current run is aborted
  zombie,    \* zombie[p]: an abandoned (watchdog) body of p may still wake up
  foreign,   \* ghost: some finish deleted a lock that was not its own
  badWrite,  \* ghost: a run wrote after it had been told to stop
  badEffect, \* ghost: a run applied an event (handler write) after it had
             \* been told to stop (V9)
  bud

vars == <<pc, lock, lost, aborted, zombie, foreign, badWrite, badEffect, bud>>
Fix(f) == f \notin AsFound
None == "none"
Active(p) == pc[p] \in {"run", "hung"}

Init ==
  /\ pc = [p \in Procs |-> "idle"]
  /\ lock = None
  /\ lost = [p \in Procs |-> FALSE]
  /\ aborted = [p \in Procs |-> FALSE]
  /\ zombie = [p \in Procs |-> FALSE]
  /\ foreign = FALSE
  /\ badWrite = FALSE
  /\ badEffect = FALSE
  /\ bud = [expire |-> ExpireBudget, hang |-> HangBudget]

\* SET NX: only when there is no key (and no run of this process: the flag)
Start(p) ==
  /\ pc[p] = "idle" /\ lock = None
  /\ lock' = p
  /\ pc' = [pc EXCEPT ![p] = "run"]
  /\ lost' = [lost EXCEPT ![p] = FALSE]
  /\ aborted' = [aborted EXCEPT ![p] = FALSE]
  /\ UNCHANGED <<zombie, foreign, badWrite, badEffect, bud>>

\* the key goes away while its holder still runs (TTL)
Expire ==
  /\ lock # None /\ bud.expire > 0
  /\ bud' = [bud EXCEPT !.expire = @ - 1]
  /\ lost' = IF Active(lock) THEN [lost EXCEPT ![lock] = TRUE] ELSE lost
  /\ lock' = None
  /\ UNCHANGED <<pc, aborted, zombie, foreign, badWrite, badEffect>>

\* a renewal finds the lock gone: the run's signal is aborted
Detect(p) ==
  /\ Active(p) /\ lost[p] /\ ~aborted[p]
  /\ aborted' = [aborted EXCEPT ![p] = TRUE]
  /\ UNCHANGED <<pc, lock, lost, zombie, foreign, badWrite, badEffect, bud>>

\* the body hangs (an await that never settles); renewals go on
Hang(p) ==
  /\ pc[p] = "run" /\ bud.hang > 0
  /\ bud' = [bud EXCEPT !.hang = @ - 1]
  /\ pc' = [pc EXCEPT ![p] = "hung"]
  /\ UNCHANGED <<lock, lost, aborted, zombie, foreign, badWrite, badEffect>>

Resume(p) ==
  /\ pc[p] = "hung"
  /\ pc' = [pc EXCEPT ![p] = "run"]
  /\ UNCHANGED <<lock, lost, aborted, zombie, foreign, badWrite, badEffect, bud>>

\* U18: the run is past its maximum run time: aborted, no more renewals, its
\* lock released if still its own, the in-process flag cleared.  The body
\* is abandoned (a zombie: it may still wake up, with its signal aborted).
Watchdog(p) ==
  /\ Fix("watchdog") /\ pc[p] = "hung"
  /\ lock' = IF lock = p THEN None ELSE lock
  /\ pc' = [pc EXCEPT ![p] = "idle"]
  /\ zombie' = [zombie EXCEPT ![p] = TRUE]
  /\ lost' = [lost EXCEPT ![p] = FALSE]
  /\ aborted' = [aborted EXCEPT ![p] = FALSE]
  /\ UNCHANGED <<foreign, badWrite, badEffect, bud>>

\* a checkpoint write / rewind of the running body.  Now behind run.check():
\* not once the signal is aborted.  As found ("checkBeforeWrite") the
\* second read's rewind had no check.
Write(p) ==
  /\ pc[p] = "run"
  /\ Fix("checkBeforeWrite") => ~aborted[p]
  /\ ~badWrite /\ aborted[p]
  /\ badWrite' = TRUE
  /\ UNCHANGED <<pc, lock, lost, aborted, zombie, foreign, badEffect, bud>>

\* the abandoned body wakes up and writes: its signal is aborted, so with
\* run.check() it throws instead
ZombieWrite(p) ==
  /\ zombie[p] /\ ~Fix("checkBeforeWrite") /\ ~badWrite
  /\ badWrite' = TRUE
  /\ UNCHANGED <<pc, lock, lost, aborted, zombie, foreign, badEffect, bud>>

\* V9: a handler of the body applies an event (order state, history row,
\* owner) - the running body after its signal was aborted, or an abandoned
\* (zombie) body that woke up.  Now every such write checks the signal
\* first (assertRunActive) and throws; as found ("abortInHandlers") only
\* checkpoint writes did.
EffectWrite(p) ==
  /\ ~Fix("abortInHandlers") /\ ~badEffect
  /\ (pc[p] = "run" /\ aborted[p]) \/ zombie[p]
  /\ badEffect' = TRUE
  /\ UNCHANGED <<pc, lock, lost, aborted, zombie, foreign, badWrite, bud>>

\* the run ends; the lock is deleted (now: only if it is still ours)
Finish(p) ==
  /\ pc[p] = "run"
  /\ pc' = [pc EXCEPT ![p] = "done"]
  /\ IF Fix("ownerToken")
     THEN /\ lock' = IF lock = p THEN None ELSE lock
          /\ UNCHANGED foreign
     ELSE /\ lock' = None
          /\ foreign' = (foreign \/ (lock # None /\ lock # p))
  /\ UNCHANGED <<lost, aborted, zombie, badWrite, badEffect, bud>>

\* nothing a replica must do: no run in progress (a hung one may stay hung)
Done == (\A p \in Procs : pc[p] # "run") /\ UNCHANGED vars

\* (a write that is allowed changes nothing in the model: only the bad one
\* is an action)
Sys  == \E p \in Procs : Start(p) \/ Finish(p) \/ Detect(p) \/ Watchdog(p)
Env  == Expire \/ (\E p \in Procs : Hang(p) \/ Resume(p) \/ Write(p) \/ ZombieWrite(p)
                                  \/ EffectWrite(p))
Next == Sys \/ Env \/ Done
Spec == Init /\ [][Next]_vars
\* a run that is not hung ends (Finish); the watchdog and the renewal fire
FairSpec == Spec /\ \A p \in Procs : WF_vars(Watchdog(p)) /\ WF_vars(Detect(p))
                                   /\ WF_vars(Finish(p))

-----------------------------------------------------------------------------
TypeOK ==
  /\ pc \in [Procs -> {"idle", "run", "hung", "done"}]
  /\ lock \in Procs \cup {None}
  /\ lost \in [Procs -> BOOLEAN] /\ aborted \in [Procs -> BOOLEAN]
  /\ zombie \in [Procs -> BOOLEAN]
  /\ foreign \in BOOLEAN /\ badWrite \in BOOLEAN /\ badEffect \in BOOLEAN

\* L1 a run never deletes the lock of another run
L1_NoForeignRelease == ~foreign

\* L2 two runs overlap only if one of them lost its lock (TTL expiry while
\*    it was stalled): of the running replicas at most one still holds a lock
\*    it was never robbed of.  As found ("ownerToken") the second holder's
\*    lock was deleted by the first, and a third replica started next to the
\*    second although neither had lost anything.  (A body abandoned by the
\*    watchdog is not running: it can not write, L5.)
L2_OverlapOnlyAfterExpiry ==
  Cardinality({p \in Procs : Active(p) /\ ~lost[p]}) <= 1

\* L3 the key, when present, belongs to a running replica
L3_KeyHasRunningHolder == lock # None => Active(lock)

\* L5 (U18) no checkpoint write after the run was told to stop (lost lock
\*    detected, or abandoned by the watchdog)
L5_NoWriteAfterStop == ~badWrite

\* L5b (V9) no event applied (no handler write) by a run after it was told
\*     to stop: the abandoned run stops at its next write, not only at a
\*     checkpoint
L5b_NoEffectAfterStop == ~badEffect

\* L4 (U18) a hung run does not keep the lock for ever: the job can run again
L4_HungRunReleasesLock == \A p \in Procs : (pc[p] = "hung" /\ lock = p) ~> (lock # p)
=============================================================================
