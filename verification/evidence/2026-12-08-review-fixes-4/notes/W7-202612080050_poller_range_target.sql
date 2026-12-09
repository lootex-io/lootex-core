-- PROPOSED by W7 (handoff H1, W7-handoff.md). To be placed as
-- db/migrations/202612080050_poller_range_target.sql by W4 / the coordinator.
-- +goose Up
-- +goose StatementBegin

-- Review 4, U19. A reorg inside the confirmation window can replace a block's
-- transfer logs; the NFT poller then reads the range again (range finality,
-- 202612080030), but a re-read syncs only what the NEW logs name: a holder
-- (ERC-1155 balance) or token (ERC-721 owner) named only by the vanished log
-- kept a stale row. Every target a read names is therefore stored here BEFORE
-- the read is applied and kept until its block is final; every read of a
-- block syncs all targets stored for it (so a re-read after a reorg, after a
-- crash between the apply and the range record, or after a second reorg,
-- also syncs the vanished ones). Rows are deleted once their block range is
-- final. Model: specs/PollerProgress.tla (`tg`, S10, PollerProgress.reorg*.cfg).
-- Code: apps/server/src/core/dao/event-poller.dao.ts rangeTargets.
CREATE TABLE IF NOT EXISTS poller_range_target
(
  -- 'nft-transfer'
  poller     varchar(32) NOT NULL,
  -- project name
  scope      text        NOT NULL,
  -- block of the log that named the target
  block      bigint      NOT NULL,
  -- contract:tokenId:from:to (the poller's sync key)
  target_key text        NOT NULL,
  -- {contractAddress, tokenId, chainId, fromAddress?, toAddress?, isErc721Burn?, blockNumber}
  target     jsonb       NOT NULL,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  PRIMARY KEY (poller, scope, block, target_key)
);

-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin

DROP TABLE IF EXISTS poller_range_target;

-- +goose StatementEnd
