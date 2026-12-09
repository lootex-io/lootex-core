---------------------------- MODULE AuthChallenge ----------------------------
(***************************************************************************)
(* Sign-in challenge of apps/server/src/api/v3/auth/auth.service.ts.       *)
(*                                                                         *)
(*   getOneTimeChallenge         builds an EIP-4361 (SIWE) message with    *)
(*                               the configured domain, URI, chain id and  *)
(*                               a fresh nonce; SET challenge:<nonce>,     *)
(*                               TTL 180 s                                 *)
(*   verifyOneTimeChallengeEth   parse the signed message, GET the key of  *)
(*                               its nonce, require stored = signed and    *)
(*                               domain / URI / chain id = configured,     *)
(*                               verify the signature (an RPC call for     *)
(*                               ERC-1271 wallets)                         *)
(*                               take the key: GET + DEL in one MULTI;     *)
(*                               sign in only if it was still there        *)
(*   handleSignInEth             issue a JWT                               *)
(*                                                                         *)
(* One victim address.  Challenges for it are issued for every nonce in    *)
(* Nonces (the victim's own and a stranger's request for the same          *)
(* address).  Each sign-in request carries any message an attacker can     *)
(* produce: any nonce, any domain.  The TTL is not modelled (expiry only   *)
(* removes keys, which none of the properties forbids).                    *)
(*                                                                         *)
(* Switches in AsFound put one guard back the way it was found:            *)
(*   "atomicConsume"  the key was deleted with a plain DEL after the       *)
(*                    verification; every request that had read it signed  *)
(*                    in                                                   *)
(*   "keyByNonce"     the key was challenge:<address>: a second challenge  *)
(*                    request for the same address replaced the pending    *)
(*                    one                                                  *)
(*   "domainBound"    the message had no domain ("none") and the server    *)
(*                    did not check one                                    *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS Requests, Nonces, AsFound

AppDomain == "app"
Domains == {"app", "evil", "none"}
Fix(f) == f \notin AsFound

Msg(n, d) == [nonce |-> n, domain |-> d]
Messages == {Msg(n, d) : n \in Nonces, d \in Domains}
NoMsg == [nonce |-> "-", domain |-> "-"]

Address == "victim"
Key(n) == IF Fix("keyByNonce") THEN n ELSE Address
Keys == Nonces \cup {Address}

VARIABLES
  store,      \* Redis: key -> stored message, or NoMsg
  issued,     \* nonces a challenge was issued for
  consumed,   \* nonces whose challenge was taken by a sign-in
  pc,         \* per request: "start" | "verified" | "done" | "rejected"
  req,        \* per request: the signed message it carries
  jwts,       \* ghost: per nonce, JWTs issued for its challenge
  jwtDomains  \* ghost: domains of the messages JWTs were issued for

vars == <<store, issued, consumed, pc, req, jwts, jwtDomains>>

Init ==
  /\ store = [k \in Keys |-> NoMsg]
  /\ issued = {}
  /\ consumed = {}
  /\ pc = [r \in Requests |-> "start"]
  /\ req = [r \in Requests |-> NoMsg]
  /\ jwts = [n \in Nonces |-> 0]
  /\ jwtDomains = {}

\* GET challenge/get for the victim's address (by anyone): a fresh nonce
Issue(n) ==
  /\ n \notin issued
  /\ issued' = issued \cup {n}
  /\ store' = [store EXCEPT ![Key(n)] =
                 Msg(n, IF Fix("domainBound") THEN AppDomain ELSE "none")]
  /\ UNCHANGED <<consumed, pc, req, jwts, jwtDomains>>

\* the request carries some message; it signs in only with the stored one
\* (the signature covers exactly the stored text) and, when domain-bound,
\* only with the configured domain
Read(r) ==
  /\ pc[r] = "start"
  /\ \E m \in Messages :
       /\ req' = [req EXCEPT ![r] = m]
       /\ pc' = [pc EXCEPT ![r] =
                   IF /\ store[Key(m.nonce)] = m
                      /\ (Fix("domainBound") => m.domain = AppDomain)
                   THEN "verified" ELSE "rejected"]
  /\ UNCHANGED <<store, issued, consumed, jwts, jwtDomains>>

\* take the key atomically; whoever finds it gone (or replaced) is rejected.
\* As found: DEL, then a JWT regardless of whether the key was still there.
Consume(r) ==
  LET m == req[r]
      k == Key(m.nonce)
  IN
  /\ pc[r] = "verified"
  /\ IF store[k] = m \/ ~Fix("atomicConsume")
     THEN /\ jwts' = [jwts EXCEPT ![m.nonce] = @ + 1]
          /\ jwtDomains' = jwtDomains \cup {m.domain}
          /\ consumed' = consumed \cup {m.nonce}
          /\ pc' = [pc EXCEPT ![r] = "done"]
     ELSE /\ pc' = [pc EXCEPT ![r] = "rejected"]
          /\ UNCHANGED <<jwts, jwtDomains, consumed>>
  /\ store' = [store EXCEPT ![k] = NoMsg]
  /\ UNCHANGED <<issued, req>>

Done == (\A r \in Requests : pc[r] \in {"done", "rejected"}) /\ UNCHANGED vars

Next ==
  \/ \E n \in Nonces : Issue(n)
  \/ \E r \in Requests : Read(r) \/ Consume(r)
  \/ Done
Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ store \in [Keys -> Messages \cup {NoMsg}]
  /\ issued \subseteq Nonces
  /\ consumed \subseteq issued
  /\ pc \in [Requests -> {"start", "verified", "done", "rejected"}]
  /\ jwts \in [Nonces -> 0..Cardinality(Requests)]
  /\ jwtDomains \subseteq Domains

\* S10  a challenge can be used for sign-in at most once
S10_ChallengeUsedAtMostOnce == \A n \in Nonces : jwts[n] <= 1

\* S10b  a JWT is only issued for a message bound to the configured domain
S10b_SignInDomainBound == jwtDomains \subseteq {AppDomain}

\* S10c  nobody can replace a pending challenge: until it is used, the
\*       challenge issued for a nonce is the one stored under it
S10c_PendingChallengeNotOverwritten ==
  \A n \in issued \ consumed : store[Key(n)].nonce = n

=============================================================================
