# AGENTS.md

Rules for coding agents and people working in this repository. Only what a
machine cannot check is written here; the rest is enforced by `pnpm verify`
(lint rules in `apps/server/.eslintrc.cjs`, `apps/client/biome.json`,
`apps/client/src/architecture.test.ts`, types, tests, TLC). When a rule here
can be turned into a lint rule, a type or a test, do that and delete it here.

## Before you say a change is done

1. Run `pnpm verify` (all stages; needs Docker) or at least
   `pnpm verify:quick`, and say which. A change to order or asset state, the
   pollers, `db/` or `apps/client/src/sdk` needs the full run.
2. Attach the evidence: verify writes `verification/evidence/<date>-<label>/`
   (`scripts/verify.sh --label <slug>`). Add a `change.md` there — what to put
   in it is in `verification/evidence/README.md`. A reviewer reads that folder
   first, the diff second.
3. Never write "verified", "passes" or "fixed" about a check you did not run.
   Say what you ran and what you did not.

## State semantics: model first, then code

* The order lifecycle is `verification/statechart-order.md`, implemented in
  `apps/server/src/core/order-state/` (the only writer of order status, backed
  by a database trigger). Ownership: `verification/statechart-asset-ownership.md`.
  Properties: `verification/invariants.md`. Product answers:
  `verification/decisions.md`. Models: `specs/*.tla` (`specs/run-tlc.sh`).
* To add, remove or re-guard a transition, or to change what a poller does
  with an event: update the statechart, the decision (ask the product owner
  if it is a product question) and the TLA+ model **first**, run TLC, then
  change the code. List the invariants you touched in `change.md`.
* Do not weaken an invariant, delete a scenario or add to
  `specs/expected-violations.txt` to get a green run. Ask.
* Do not answer an open product question by implementing it.

## Secrets and configuration

* Never open, create or commit a file whose name starts with `.env` other
  than `.env.example`. Never paste a key, RPC URL with a key, or a private key
  into code, tests, logs or evidence.
* New configuration: document it in `apps/server/configs/.env.example` (or
  `apps/client/.env.example`) and read it through `apps/server/src/configuration/`
  or `ActiveChainConfig`.

## Do not

* Put a new external service on the critical path (browse, list, buy, offer,
  cancel, order status). Runtime dependencies are Postgres, Redis, one RPC
  endpoint and a public IPFS gateway; anything else must be optional and
  degrade quietly without its key.
* Write chain ids or contract addresses as literals, or write order status
  outside `core/order-state` (lint rejects both; do not add an exception
  without a comment that says why, and mention it in `change.md`).
* Hide an error from a poller: a handler must throw when it could not apply
  an event, so that it is retried and, after `EVENT_POLLER_MAX_ATTEMPTS`,
  parked in `poller_dead_letter` where an operator sees it.
* Trust request data: an address, chain id, transaction hash or log in a
  request is a claim; read the fact from the configured chain and contract.

## Adding an e2e scenario

* One file per topic in `e2e/tests/NN-topic.test.ts` (run in file-name order
  on one shared fork and database). Use the helpers of `e2e/helpers/harness.ts`
  (SDK flows the way the modals call them, `sql`, `waitFor`, `rpcFault`).
* Take token ids nobody else uses (see `docker-compose.e2e.yml` for the
  whitelisted range) or mint fresh ones; leave tokens and settings as you
  found them, so the suite can run twice on one stack.
* A bug fix comes with a scenario or test that fails without the fix; say in
  `change.md` that you saw it fail.
* Browser flows (Playwright, injected wallet) live in `e2e/browser/`
  (`e2e/run.sh browser`); they are not part of `verify --quick`.
