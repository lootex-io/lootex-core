# Marketplace API and indexers

Run the [Compose stack](../../README.md#choose-a-network) to start the API,
Postgres, both Redis roles and the Seaport and NFT transfer pollers.
Development API documentation is at [Swagger](http://localhost:2999/api/doc).

```sh
curl -fsS http://localhost:2999/api/v3/orders/platform-fee
curl -fsS 'http://localhost:2999/api/v3/collections?limit=5&page=1'
```

[Chain settings](configs/.env.example) · [Collection whitelist](src/common/utils/nft-whitelist.ts) ·
[Order lifecycle](../../verification/statechart-order.md) · [Public routes](../../verification/public-endpoints.md)

Run `pnpm --filter @lootex-core/server test` from the repository root.
Use the [fork harness](../../e2e/README.md) for DB-backed tests.
