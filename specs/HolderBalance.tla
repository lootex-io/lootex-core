----------------------------- MODULE HolderBalance -----------------------------
EXTENDS Naturals, FiniteSets
CONSTANT AsFound
\* Two pollers and a provider returning in arbitrary order for a single holder.
\* 0 denotes a provider observation with no block. Either chain read can be zero.
VARIABLES pending, stamp, balance, zeroAt
vars == <<pending, stamp, balance, zeroAt>>
Value(b) == IF b = zeroAt THEN 0 ELSE b + 1
Init == /\ pending = 0..2 /\ stamp = 0 /\ balance = 0 /\ zeroAt \in 1..2
Write(b) == /\ b \in pending /\ pending' = pending \ {b}
            /\ IF b >= stamp
               THEN /\ stamp' = b /\ balance' = Value(b)
               ELSE UNCHANGED <<stamp, balance>>
            /\ UNCHANGED zeroAt
Next == (\E b \in pending : Write(b)) \/ (pending = {} /\ UNCHANGED vars)
Spec == Init /\ [][Next]_vars
NewestWins == \A b \in (1..2) \ pending : stamp >= b /\ balance = Value(stamp)
ZeroSurvives == (zeroAt = 2 /\ 2 \notin pending) => balance = 0
================================================================================
