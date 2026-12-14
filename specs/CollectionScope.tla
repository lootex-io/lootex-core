-------------------------- MODULE CollectionScope --------------------------
EXTENDS Naturals, FiniteSets
CONSTANT AsFound
\* Two projects on one ERC-721. The seed is a strict subset of our project.
VARIABLES imported, orders, cursor
vars == <<imported, orders, cursor>>
Allowed == {1, 2}
AllIds == {0, 1, 2, 3}
Init == /\ imported = {1} /\ orders = {} /\ cursor = 0
Transfer == /\ cursor < 4
            /\ imported' = IF cursor \in Allowed THEN imported \cup {cursor} ELSE imported
            /\ cursor' = cursor + 1
            /\ UNCHANGED orders
Import(id) == /\ id \in Allowed /\ imported' = imported \cup {id}
              /\ UNCHANGED <<orders, cursor>>
\* A contract-wide criteria offer could settle against any project.
Submit(ids) == /\ ids \subseteq Allowed
               /\ orders' = orders \cup ids /\ UNCHANGED <<imported, cursor>>
Next == Transfer \/ (\E id \in AllIds : Import(id) \/ Submit({id})) \/ Submit(AllIds)
Spec == Init /\ [][Next]_vars
ProjectOnly == imported \subseteq Allowed /\ orders \subseteq Allowed
TransfersApplied == cursor = 4 => Allowed \subseteq imported
=============================================================================
