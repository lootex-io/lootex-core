# W4 handoffs

None. The Z4 fix needs no change in files I do not own: the existing method `GatewayService.getContractOwnerOnChain` / `RpcService.getContractOwner` was made uncached and kept its name. The specs in other workers' areas that stub it pass unchanged: `api/v3/collection/collection.update.spec.ts` and `api/v3/asset/asset.sync-collection.spec.ts`.

For whoever owns these files later: `event-poller.dao.ts` `getLatestBlockNumber` keeps its 5 s `@Cacheable`. It is exempted in `core/order-state/decision-reads-uncached.review8.spec.ts`, with the reason written there. If its use changes, for example if the head starts being used as a lower bound of what was applied, that exemption is wrong and must go.
