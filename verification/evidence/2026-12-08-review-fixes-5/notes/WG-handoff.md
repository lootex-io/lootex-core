# WG handoff requests

## H1 (V12) apps/server/src/api/v3/auth/auth.decorator.spec.ts — test expects the old (wrong) derivation; currently FAILS after V12
The test "production, API on a sibling subdomain of APP_URL: SameSite=Lax and Secure" (~line 45-52) encodes exactly the guess V12 removes: sibling hosts app.example.com + api.example.com are now "undecided" (example.com might be a public suffix, like co.uk), so the derived value is None and a production boot refuses without AUTH_COOKIE_SAMESITE (configuration.module.ts validateConfig). Replace that test with:

```ts
  // review 4, product default (e): Lax when API and app are certainly same-site
  it('production, API under APP_URL\'s host: SameSite=Lax and Secure', () => {
    setEnv({
      AUTH_LOCAL_COOKIE: 'false',
      APP_URL: 'https://example.com',
      API_PUBLIC_URL: 'https://api.example.com/api',
    });
    expect(authCookieOptions()).toMatchObject({ sameSite: 'lax', secure: true });
  });

  // review 5, V12: sibling hosts cannot be decided without the public suffix
  // list; the operator says which (production refuses to boot otherwise)
  it('production, sibling subdomains: None unless AUTH_COOKIE_SAMESITE=lax', () => {
    setEnv({
      AUTH_LOCAL_COOKIE: 'false',
      APP_URL: 'https://app.example.com',
      API_PUBLIC_URL: 'https://api.example.com/api',
    });
    expect(authCookieOptions()).toMatchObject({ sameSite: 'none', secure: true });
    setEnv({
      AUTH_LOCAL_COOKIE: 'false',
      APP_URL: 'https://app.example.com',
      API_PUBLIC_URL: 'https://api.example.com/api',
      AUTH_COOKIE_SAMESITE: 'lax',
    });
    expect(authCookieOptions()).toMatchObject({ sameSite: 'lax', secure: true });
  });
```
(check setEnv resets AUTH_COOKIE_SAMESITE between calls — it is in the KEYS list at line 14, so yes if setEnv clears KEYS first.) Also rename the later test title "overrides a same-site judgement" -> "overrides the derived value" (shop-a.co.uk + shop-b.co.uk is now derived as None anyway).

## H2 (V12) README.md ~line 190 (origin row) — text change
Replace "The production session cookie is `SameSite=Lax` when `APP_URL` and `API_PUBLIC_URL` are the same site and `None` (+ `Secure`) when they are not (rule in `.env.example`)" with:
"The production session cookie is `SameSite=Lax` when `APP_URL` and `API_PUBLIC_URL` are certainly the same site (same host, or one host under the other) and `None` (+ `Secure`) when they are certainly not; for sibling hosts (`app.example.com` + `api.example.com`) the server cannot tell without the Public Suffix List, and a production process with `AUTH_LOCAL_COOKIE=false` refuses to start until `AUTH_COOKIE_SAMESITE` is `lax` (your own domain) or `none` (rule in `.env.example`; review 5, V12)".
Upgrade note for README: an existing production deployment on sibling subdomains must add `AUTH_COOKIE_SAMESITE=lax` before upgrading, or the processes refuse to start with a message saying so.

## H3 (V12) verification/decisions.md — append to the decision recording default (e) of review 4 (SameSite):
"Review 5, V12 (orchestrator default, NOT yet confirmed by the product owner): Lax is derived only when certain (same host, or one host under the other, not below a known public suffix); sibling hosts are undecided and a production boot with the production cookie refuses until AUTH_COOKIE_SAMESITE=lax|none; an AUTH_COOKIE_SAMESITE other than lax/none/empty refuses a production boot as well."

## H4 (V13, optional) controllers' refreshScope shared with the consumers
asset.controller.ts (GET assets/:chain/:contract/:tokenId), collection.controller.ts (GET collections/:slug), explore.controller.ts (GET explore/assets): the Bull consumers now declare the same refreshScope minus `queueRefresh(...)` (asset.consumer.ts, collection.consumer.ts, explore.consumer.ts). If WD wants one definition, export e.g. `ASSET_PAGE_WRITES = [ASSET_IMPORT, times(ASSET_PAGE_REVALIDATIONS_MAX, ORDER_REVALIDATION), BEST_COLLECTION_OFFER]` from the controller and use `refreshScope(1, ...ASSET_PAGE_WRITES, queueRefresh(QueueAsset.name))` there and `refreshScope(1, ...ASSET_PAGE_WRITES)` in the consumer. Not required for correctness.

## H5 (V19) README.md upgrade notes (the list around lines 448-490) — add:
"`202612080070_order_sync_cursor.sql` (table `order_sync_cursor`, index `seaport_order_start_time_id_index`): the 30 s order-sync task keeps its started-orders position in the database (review 5, V19) instead of process memory, so an order whose start time falls in a downtime is still ranked. The migration seeds the position at the beginning: the first runs after the upgrade go once through every offerable order, 500 orders per 30 s run (idempotent best-order recomputes through the rate-limited Order queue). The index is created without CONCURRENTLY (short write lock on `seaport_order`)."

## H6 (decision 49) PUT collections refusal — apps/server/src/core/dao/collection-dao.ts `forbiddenFeeRecipients` (~line 387) and apps/server/src/api/v3/collection/collection.controller.ts (~line 280-296)
Today `forbiddenFeeRecipients` selects only `c.is_wrapped = true` currencies, so a non-wrapped currency contract of the chain (e.g. USDC) is accepted as creatorFeeAddress. Change:
- collection-dao.ts: replace the body with the shared list readers (configuration/marketplace-contracts.ts, already in the tree):
```ts
  async forbiddenFeeRecipients(collectionContract: string): Promise<FeeRecipientDenyList> {
    return {
      exchanges: ActiveChainConfig.contracts.seaport ?? [],
      // review 5, decision 49: every currency contract of the chain, not only the wrapped token
      currencies: await currencyContractAddresses(this.sequelizeInstance),
      collectionContract,
    };
  }
```
(imports: `import { currencyContractAddresses } from '@/configuration/marketplace-contracts';` and `import { FeeRecipientDenyList } from '@/core/order-shape/order-shape';`; keep the `ActiveChainConfig.contracts.seaport` source it uses today.)
- collection.controller.ts: replace the `.has(sentAddress.toLowerCase())` test with
```ts
      const denied = isUsableFeeRecipient(sentAddress)
        ? deniedFeeRecipient(sentAddress, await this.collectionDao.forbiddenFeeRecipients(existCollection.contractAddress))
        : null;
      if (denied !== null) {
        throw new HttpException(`creatorFeeAddress can not be ${denied}`, 400);
      }
```
(import `deniedFeeRecipient` next to `isUsableFeeRecipient` from '@/core/order-shape/order-shape'). The existing message "can not be a marketplace, currency or collection contract" may be kept instead if a test matches it — grep e2e/tests for "marketplace, currency or collection".
- Test to add (WD or whoever owns the controller spec / e2e): PUT collections/:slug with creatorFeeAddress = a non-wrapped currency of the chain -> 400. On stack A the e2e currency table of chain 1868 has only ETH (zero) + WETH, so an e2e needs to INSERT a currency row (and delete it after).
- Also: rows stored BEFORE this rule whose creator_fee_address is now denied keep being charged (creatorFeeRule only checks usability). Operator query for the README operator notes: `SELECT c.slug, c.creator_fee_address FROM collections c JOIN currency cu ON lower(convert_from(cu.address,'utf8')) = lower(c.creator_fee_address) WHERE cu.deleted_at IS NULL;` (adapt the column types; creator_fee_address is text).

## H7 (decision 49) client creator-fee form — WE: apps/client/src/features/collection-browser/creator-fee-form.ts (+ dialog), and apps/client/src/sdk/exports/order.ts (owner?)
- apps/client/src/sdk/exports/order.ts: export `deniedFeeRecipient` and `type FeeRecipientDenyList` from '../order/order-shape' next to `isUsableFeeRecipient` (they exist now in the shared order-shape.ts, byte-identical on both sides).
- creator-fee-form.ts: take an optional `deny?: FeeRecipientDenyList` argument and, when the typed recipient is usable, set `recipientError = \`This address is ${reason}; a fee sent there is lost.\`` when `deniedFeeRecipient(typed, deny)` returns a reason. The dialog passes `{ exchanges: [<the client's Seaport address constant>], currencies: [WETH9[activeChain.id].address, ...any other currency the client lists for the chain], collectionContract: collection.contractAddress }`. The server's list (currency table) stays the authority (PUT answers 400); the client list is a convenience and may be smaller.
- tests: creator-fee-form test: a currency contract / the collection contract as recipient -> recipientError, isValid false; a wallet -> valid.
