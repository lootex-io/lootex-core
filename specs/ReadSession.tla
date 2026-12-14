---------------------------- MODULE ReadSession ----------------------------
(***************************************************************************)
(* Review 7 Y4 / Y6 / Y9 (and the read side of Y3): how one derivation of   *)
(* an order's state reads the chain (OrderStateService: the read session of  *)
(* `readChain` / `revalidate` / the creation-time derivation of POST        *)
(* orders).                                                                 *)
(*                                                                         *)
(* The RPC endpoint is load-balanced over two backends that answer the     *)
(* requests in turn (round robin): "a" at the chain head, "b" Lag blocks   *)
(* behind it.  A backend answers a call pinned to a block it has not got   *)
(* with an error ("header not found").  Every derivation must read at or   *)
(* past its required block: the largest of the order's own last read        *)
(* (`floor`: chain_read_block, the previous derivation's block) and the     *)
(* latest block the server has observed (`obs`: the pollers' saved          *)
(* progress, confirmations 0 here, i.e. the head of the node that answered  *)
(* the poller).  `StaleAhead`: the saved progress is above every head      *)
(* (re-forked dev chain, a future EVENT_POLLER_START_BLOCK, a stale row).   *)
(*                                                                         *)
(* Now:                                                                     *)
(*   oneHead        one head per derivation (the first eth_blockNumber at or *)
(*                  past the required block, retried a bounded number of   *)
(*                  times with backoff), every read pinned to it; a call    *)
(*                  that a backend can not answer at that block is retried  *)
(*                  at the SAME block (backoff) - as found every read asked *)
(*                  the head again and pinned its call to that head, and    *)
(*                  the immediate retries kept the phase of the round robin *)
(*   revertFinal    a revert from a node at or past the pinned block is the *)
(*                  contract's answer: returned at once (as found the RPC   *)
(*                  index was rotated and the call retried; the LAST error  *)
(*                  decided, so a node error after it made it transient)    *)
(*   clampStale     after ClampAfter derivations in a row failed only       *)
(*                  because every head was below the saved progress, the    *)
(*                  observed part of the requirement is clamped to the     *)
(*                  highest head seen (and logged loudly); the order's own  *)
(*                  floor and a caller's named block are never clamped (as  *)
(*                  found every decision read was "behind" for ever)        *)
(*   continuousLag  (review 8 Z10) the lag is CONTINUOUS: a period without *)
(*                  any read (longer than OBSERVED_AHEAD_CONTINUITY_MS)     *)
(*                  ends it, so does a read that reaches the saved          *)
(*                  progress (as found `aheadSince` survived idle periods:  *)
(*                  a brief lag minutes after an earlier one clamped at     *)
(*                  once - R6)                                              *)
(*   strictNoClamp  (review 8 Z10) the clamp is never applied to a          *)
(*                  creation-time (POST orders) or sync (GET / PUT          *)
(*                  orders/sync) decision: those answer 503 while every    *)
(*                  head is below the saved progress (as found they were    *)
(*                  clamped too: an order stored `active` from a head      *)
(*                  below a block the pollers had already consumed - R7)   *)
(* AsFound puts guards back.  Model of the code in                         *)
(* apps/server/src/core/order-state/order-state.service.ts (`ReadSession`). *)
(***************************************************************************)
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS
  H0,            \* chain head at the start
  MaxHead,       \* the head may advance up to this block
  Lag,           \* how far backend "b" is behind
  HeadAttempts,  \* eth_blockNumber attempts of a session (now)
  CallAttempts,  \* attempts of one pinned call (now)
  RpcAttempts,   \* attempts of one read as found (head + call each)
  Calls,         \* reads of one derivation
  Sessions,      \* derivations made one after another (the next one's
                 \* floor is the block the previous one read at)
  StaleAhead,    \* BOOLEAN: the saved progress is above every head
  ClampAfter,    \* derivations failing on the saved progress before clamping
  Reverts,       \* BOOLEAN: the first read of each derivation reverts (a
                 \* burned token's ownerOf)
  StuckEpisodes, \* (Z10) brief episodes in which every backend is stuck at
                 \* the head it had when the episode began while the chain
                 \* (and the pollers' saved progress) move on: a fallback
                 \* RPC behind.  Each lasts fewer than ClampAfter failing
                 \* derivations (it is brief: never a reason to clamp)
  Gaps,          \* (Z10) idle periods: no read for longer than the
                 \* continuity window
  AsFound

Fix(g) == g \notin AsFound
Max(a, b) == IF a > b THEN a ELSE b
Min(a, b) == IF a < b THEN a ELSE b
Other(be) == IF be = "a" THEN "b" ELSE "a"

VARIABLES
  head,      \* the chain head (backend a)
  obs,       \* the saved poller progress (observed block)
  turn,      \* the backend the next request goes to
  sess,      \* the derivation being made (1..Sessions; Sessions+1 = all done)
  phase,     \* "head" | "call"
  tries,     \* attempts of the current head / call (now) or read (as found)
  pin,       \* the block the current read is pinned to
  obsAt,     \* the saved progress when that block was chosen
  ci,        \* the read of the derivation being made (1..Calls)
  reads,     \* blocks the current derivation read at
  floor,     \* the order's chain_read_block
  staleRuns, \* derivations in a row that failed only on the saved progress
  maxSeen,   \* highest head any backend answered
  clamped,   \* the current derivation's observed requirement is clamped
  lastErr,   \* as found: the error of the last attempt ("node" | "revert")
  results,   \* outcome of each derivation: "ok" | "verdict" | "transient"
  low,       \* ghost: a read below the block it had to be valid for
  revertLost,\* ghost: a revert at a valid block that ended "transient"
  \* ---- review 8 Z10 ----
  strict,    \* the current derivation is a creation-time / sync decision
  kinds,     \* kind of each finished derivation: "read" | "strict"
  stuck,     \* every backend is stuck at stuckAt (a brief episode)
  stuckAt,   \* the head the backends are stuck at
  stuckLeft, \* episodes left
  epFails,   \* derivations that failed during the current episode
  sep,       \* since the last episode, a read reached the saved progress
             \* or an idle gap passed (episodes are separate)
  gapsLeft,  \* idle gaps left
  clampUsed, \* ghost: a read accepted below the saved progress by the clamp
  strictLow  \* ghost: a strict derivation read below the saved progress

z10V == <<strict, kinds, stuck, stuckAt, stuckLeft, epFails, sep, gapsLeft,
          clampUsed, strictLow>>
vars == <<head, obs, turn, sess, phase, tries, pin, obsAt, ci, reads, floor,
          staleRuns, maxSeen, clamped, lastErr, results, low, revertLost, z10V>>

HeadOf(be) == LET n == IF be = "a" THEN head ELSE head - Lag
              IN  IF stuck THEN Min(n, stuckAt) ELSE n
\* Z10: the clamp applies to read paths only; a strict derivation (POST
\* orders, GET / PUT orders/sync) keeps the full requirement (503)
ClampEff   == clamped /\ ~(strict /\ Fix("strictNoClamp"))
ObsEff     == IF ClampEff THEN Min(obs, maxSeen) ELSE obs
\* floor represents the hard minimum, including any caller-named block.
\* For an owner conflict during a range import it includes the multicall
\* block. Lag can clamp ObsEff only, never this minimum.
Required   == Max(floor, ObsEff)
\* a read answered at block b: below what it had to be valid for?
LowWith(b) == low \/ b < floor \/ (b < obsAt /\ ~ClampEff)

Init ==
  /\ head = H0
  /\ obs = IF StaleAhead THEN MaxHead + 1 ELSE H0
  /\ turn \in {"a", "b"}
  /\ sess = 1 /\ phase = "head" /\ tries = 0 /\ pin = 0 /\ obsAt = 0 /\ ci = 1
  /\ reads = {} /\ floor = 0 /\ staleRuns = 0 /\ maxSeen = 0
  /\ clamped = FALSE /\ lastErr = "node"
  /\ results = <<>> /\ low = FALSE /\ revertLost = FALSE
  /\ strict \in BOOLEAN /\ kinds = <<>>
  /\ stuck = FALSE /\ stuckAt = 0 /\ stuckLeft = StuckEpisodes /\ epFails = 0
  /\ sep = TRUE /\ gapsLeft = Gaps /\ clampUsed = FALSE /\ strictLow = FALSE

\* the chain moves on (the pollers keep up: confirmations 0)
Tick ==
  /\ head < MaxHead
  /\ head' = head + 1
  /\ obs' = IF StaleAhead THEN obs ELSE head + 1
  /\ UNCHANGED <<turn, sess, phase, tries, pin, obsAt, ci, reads, floor, staleRuns,
                 maxSeen, clamped, lastErr, results, low, revertLost, z10V>>

\* ---- review 8 Z10: a brief lag of the whole endpoint, idle periods ----
\* An episode begins only once the previous one is over for the code too:
\* a read reached the saved progress since, or an idle gap passed.  (Two
\* episodes with neither in between ARE one lag, as the code sees it.)
StuckStart ==
  /\ ~stuck /\ stuckLeft > 0 /\ sep
  /\ stuck' = TRUE /\ stuckAt' = head /\ stuckLeft' = stuckLeft - 1
  /\ epFails' = 0 /\ sep' = FALSE
  /\ UNCHANGED <<head, obs, turn, sess, phase, tries, pin, obsAt, ci, reads, floor,
                 staleRuns, maxSeen, clamped, lastErr, results, low, revertLost,
                 strict, kinds, gapsLeft, clampUsed, strictLow>>

StuckEnd ==
  /\ stuck
  /\ stuck' = FALSE
  /\ UNCHANGED <<head, obs, turn, sess, phase, tries, pin, obsAt, ci, reads, floor,
                 staleRuns, maxSeen, clamped, lastErr, results, low, revertLost,
                 strict, kinds, stuckAt, stuckLeft, epFails, sep, gapsLeft,
                 clampUsed, strictLow>>

\* No read for longer than the continuity window (between derivations,
\* after an episode: an idle period inside one is the same lag).
\* Now (continuousLag): the lag observed before it is forgotten.  As found
\* `aheadSince` kept its start: the idle time counted as lag, so the next
\* derivation that fails on the saved progress clamped at once.
Gap ==
  /\ gapsLeft > 0 /\ ~stuck /\ sess <= Sessions /\ phase = "head" /\ tries = 0
  /\ gapsLeft' = gapsLeft - 1 /\ sep' = TRUE
  /\ IF Fix("continuousLag")
     THEN staleRuns' = 0 /\ clamped' = FALSE
     ELSE /\ staleRuns' = IF staleRuns > 0 THEN Max(staleRuns, ClampAfter) ELSE 0
          /\ UNCHANGED clamped
  /\ UNCHANGED <<head, obs, turn, sess, phase, tries, pin, obsAt, ci, reads, floor,
                 maxSeen, lastErr, results, low, revertLost,
                 strict, kinds, stuck, stuckAt, stuckLeft, epFails, clampUsed, strictLow>>

\* A derivation ends with r.  newFloor: the order's chain_read_block after it
\* (raised by a successful derivation).  staleCause: it failed only because
\* every head was below the saved progress.  The next derivation clamps the
\* saved progress once ClampAfter derivations in a row failed on it and no
\* head has reached it since (clampStale).
End(r, newFloor, staleCause, sawRevert, seen) ==
  LET \* a read of this derivation reached the saved progress (as it was
      \* when its head was chosen: OrderStateService compares with that)
      reached == seen >= obs \/ (r # "transient" /\ phase = "call" /\ pin >= obsAt)
      runs == IF reached THEN 0
              ELSE IF r = "transient" /\ staleCause THEN staleRuns + 1
              ELSE staleRuns
  IN /\ results' = Append(results, r)
     /\ sess' = sess + 1
     /\ phase' = "head" /\ tries' = 0 /\ ci' = 1 /\ reads' = {} /\ lastErr' = "node"
     /\ floor' = newFloor
     /\ staleRuns' = runs
     /\ clamped' = (Fix("clampStale") /\ runs >= ClampAfter /\ ~reached)
     /\ revertLost' = (revertLost \/ (sawRevert /\ r = "transient"))

\* ---- now: one head per derivation, calls retried at that block ----
NowHead ==
  LET h    == HeadOf(turn)
      seen == Max(maxSeen, h)
  IN /\ phase = "head"
     /\ turn' = Other(turn)
     /\ maxSeen' = seen
     /\ UNCHANGED low
     /\ IF h >= Required
        THEN /\ pin' = h /\ obsAt' = obs /\ phase' = "call" /\ tries' = 0
             /\ UNCHANGED <<sess, ci, reads, floor, staleRuns, clamped, lastErr,
                            results, revertLost>>
        ELSE IF tries + 1 >= HeadAttempts
             THEN /\ End("transient", floor, h >= floor, FALSE, seen) /\ UNCHANGED <<pin, obsAt>>
             ELSE /\ tries' = tries + 1
                  /\ UNCHANGED <<sess, phase, pin, obsAt, ci, reads, floor, staleRuns,
                                 clamped, lastErr, results, revertLost>>

NowCall ==
  /\ phase = "call"
  /\ turn' = Other(turn)
  /\ UNCHANGED <<maxSeen, pin, obsAt>>
  /\ IF HeadOf(turn) >= pin
     THEN /\ low' = LowWith(pin)
          /\ IF Reverts /\ ci = 1 /\ ~Fix("revertFinal") /\ tries + 1 < CallAttempts
             THEN \* as found: retried at the next node; the last error decides
                  /\ tries' = tries + 1 /\ lastErr' = "revert"
                  /\ UNCHANGED <<sess, phase, ci, reads, floor, staleRuns, clamped,
                                 results, revertLost>>
             ELSE IF Reverts /\ ci = 1
             THEN End("verdict", floor, FALSE, TRUE, maxSeen)  \* final, no retry
             ELSE IF ci = Calls
             THEN End("ok", Max(floor, pin), FALSE, FALSE, maxSeen)
             ELSE /\ ci' = ci + 1 /\ tries' = 0 /\ reads' = reads \cup {pin}
                  /\ UNCHANGED <<sess, phase, floor, staleRuns, clamped,
                                 lastErr, results, revertLost>>
     ELSE IF tries + 1 >= CallAttempts
          THEN /\ End("transient", floor, FALSE, lastErr = "revert", maxSeen) /\ UNCHANGED low
          ELSE /\ tries' = tries + 1
               /\ UNCHANGED <<sess, phase, ci, reads, floor, staleRuns,
                              clamped, lastErr, results, low, revertLost>>

\* ---- as found: every read asks the head again, immediate retries ----
OldHead ==
  LET h    == HeadOf(turn)
      seen == Max(maxSeen, h)
  IN /\ phase = "head"
     /\ turn' = Other(turn)
     /\ maxSeen' = seen
     /\ UNCHANGED low
     /\ IF h >= Required
        THEN /\ pin' = h /\ obsAt' = obs /\ phase' = "call"
             /\ UNCHANGED <<sess, tries, ci, reads, floor, staleRuns, clamped, lastErr,
                            results, revertLost>>
        ELSE IF tries + 1 >= RpcAttempts
             THEN \* the last error decides
                  /\ End(IF lastErr = "revert" THEN "verdict" ELSE "transient",
                         floor, h >= floor, lastErr = "revert", seen)
                  /\ UNCHANGED <<pin, obsAt>>
             ELSE /\ tries' = tries + 1 /\ lastErr' = "node"
                  /\ UNCHANGED <<sess, phase, pin, obsAt, ci, reads, floor, staleRuns,
                                 clamped, results, revertLost>>

\* the highest block of a set (the block the derivation records)
Top(S) == CHOOSE m \in S : \A x \in S : x <= m

OldCall ==
  /\ phase = "call"
  /\ turn' = Other(turn)
  /\ UNCHANGED <<maxSeen, pin, obsAt>>
  /\ IF HeadOf(turn) >= pin
     THEN /\ low' = LowWith(pin)
          /\ IF Reverts /\ ci = 1 /\ ~Fix("revertFinal")
             THEN \* the revert is retried at another node; the last error decides
                  IF tries + 1 >= RpcAttempts
                  THEN End("verdict", floor, FALSE, TRUE, maxSeen)
                  ELSE /\ tries' = tries + 1 /\ lastErr' = "revert" /\ phase' = "head"
                       /\ UNCHANGED <<sess, ci, reads, floor, staleRuns, clamped,
                                      results, revertLost>>
             ELSE IF Reverts /\ ci = 1
             THEN End("verdict", floor, FALSE, TRUE, maxSeen)
             ELSE IF ci = Calls
             THEN End("ok", Max(floor, Top(reads \cup {pin})), FALSE, FALSE, maxSeen)
             ELSE /\ ci' = ci + 1 /\ tries' = 0 /\ phase' = "head"
                  /\ reads' = reads \cup {pin}
                  /\ UNCHANGED <<sess, floor, staleRuns, clamped, lastErr, results,
                                 revertLost>>
     ELSE IF tries + 1 >= RpcAttempts
          THEN /\ End(IF lastErr = "revert" THEN "verdict" ELSE "transient",
                      floor, FALSE, lastErr = "revert", maxSeen)
               /\ UNCHANGED low
          ELSE /\ tries' = tries + 1 /\ phase' = "head"
               /\ lastErr' = IF lastErr = "revert" THEN "revert" ELSE "node"
               /\ UNCHANGED <<sess, ci, reads, floor, staleRuns, clamped,
                              results, low, revertLost>>

\* R2 is about the reads of one derivation: the set includes the read that
\* ends it (checked on the step, see R2 below)
Request ==
  /\ sess <= Sessions
  \* Z10: an episode is brief - fewer than ClampAfter derivations fail in it
  /\ ~(stuck /\ epFails + 1 >= ClampAfter)
  /\ IF Fix("oneHead") THEN NowHead \/ NowCall ELSE OldHead \/ OldCall
  /\ UNCHANGED <<head, obs, stuck, stuckAt, stuckLeft, gapsLeft>>
  \* ghosts: a call answered now, at `pin`, below the saved progress
  /\ LET answered == phase = "call" /\ HeadOf(turn) >= pin /\ pin < obsAt
     IN  /\ clampUsed' = (clampUsed \/ (answered /\ ClampEff))
         /\ strictLow' = (strictLow \/ (answered /\ strict))
  /\ IF sess' > sess
     THEN /\ kinds' = Append(kinds, IF strict THEN "strict" ELSE "read")
          /\ strict' \in BOOLEAN
          /\ epFails' = IF stuck /\ results'[Len(results')] = "transient"
                        THEN epFails + 1 ELSE epFails
          \* a derivation that failed below the saved progress is part of
          \* the current lag; one that reached it ends it
          /\ sep' = IF staleRuns' = 0 THEN TRUE
                    ELSE IF results'[Len(results')] = "transient" THEN FALSE
                    ELSE sep
     ELSE UNCHANGED <<strict, kinds, epFails, sep>>

Done ==
  /\ sess > Sessions
  /\ UNCHANGED vars

Next == Tick \/ Request \/ StuckStart \/ StuckEnd \/ Gap \/ Done
Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------
TypeOK ==
  /\ head \in H0..MaxHead
  /\ turn \in {"a", "b"}
  /\ phase \in {"head", "call"}
  /\ sess \in 1..(Sessions + 1)
  /\ \A i \in 1..Len(results) : results[i] \in {"ok", "verdict", "transient"}

\* R1  every read of a derivation is at or past its required block: the
\*     order's own last read always; the saved progress unless the
\*     derivation clamped it (only after ClampAfter derivations in a row
\*     found every head below it)
R1_ReadsAtOrPastRequired == ~low

\* R2  one derivation reads one block (a consistent snapshot of the chain)
R2_OneBlockPerDerivation == Cardinality(reads \cup (IF phase = "call" THEN {pin} ELSE {})) <= 1

\* R3  a revert from a node at or past the required block is a verdict
\*     (the contract's answer), never a transient failure
R3_RevertIsVerdict == ~revertLost

\* R4  behind a round-robin endpoint with a backend one block behind, and a
\*     saved progress the healthy backend has, no derivation fails (the
\*     e2e scenario 31: zero 503 for a maker who did not just change
\*     anything on chain)
R4_NoTransientBehindBalancer ==
  ~StaleAhead => \A i \in 1..Len(results) : results[i] # "transient"

\* R5  a saved progress above every head does not stop decisions for good:
\*     once ClampAfter derivations failed on it, the next ones succeed
\*     (read paths: a strict derivation answers 503 instead, R7)
R5_StaleProgressRecovers ==
  (StaleAhead /\ sess > Sessions) =>
    \A i \in (ClampAfter + 1)..Len(results) :
      kinds[i] = "read" => results[i] # "transient"

\* R6  (review 8 Z10) a brief lag never clamps: with a saved progress that
\*     the chain does reach, no read is accepted below it.  As found
\*     ("continuousLag") the start of an earlier lag survived an idle period
\*     and the next brief lag clamped at once.
R6_NoClampOnBriefLag == ~StaleAhead => ~clampUsed

\* R7  (review 8 Z10) a creation-time or sync decision never reads below the
\*     saved progress, clamp or not: it answers 503 (transient) instead.  As
\*     found ("strictNoClamp") POST orders could store an order `active`
\*     from a head below a block the pollers had already consumed.
R7_StrictNeverBelowObserved == ~strictLow
=============================================================================
