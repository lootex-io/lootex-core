# W5 handoffs

No edits needed in files I do not own.

For the coordinator (decision, not an edit):
- `apps/server/src/api/v3/order/order.dto.ts` `GetOrderDTO.traits` (isTraitQuery)
  is accepted by `GET api/v3/orders` but never read by the order service: a
  filter the API validates and silently ignores. Either remove it from the DTO
  (and regenerate e2e/fixtures/route-matrix.json) or implement it.
- `castable.spec.ts` now flags `core/startup-jobs/startup-job-runner.ts:366-368`
  (`::int` casts on aggregates). Those are casts of `count(*)` / `max(attempts)`,
  not of stored text; the owner should either route them through castable.ts or
  extend the guard's allowance, not mine to decide.
