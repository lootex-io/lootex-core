# Collection rankings, gallery and missing images

## What changed and why
Home and Collections share a table. Top ranks curated projects by OpenSea ETH volume and Sales ranks by the reported number of sales. Floor and owner figures come from the same OpenSea response. The project browser separates indexed ownership, stored image URLs and actual image loading. Its default price sort puts existing images first within ties. Asset creation time and the unique ID still break remaining ties.

Before the change only one of the first 20 BAYC results had a URL. With price ties broken by image presence all 20 had URLs. The default IPFS gateway returned HTTP 429. Chromium displayed 0 of 20 before the fallback and 20 of 20 after it in one run. Repeated browsing across 14 projects then hit limits on both gateways. See gallery-before-lazy-loading.json for that intermediate run. The final grid requests visible images on demand and offers a file-only retry. Only Hard Refresh requests per-token metadata.

## Invariants and decisions
No order, asset state, fee, signing or poller transition changed. URL rendering still uses safeImageUrl. The alternate IPFS request preserves the public content path and excludes query strings and private gateways. The SQL join and sort terms are fixed text. The existing paged-order test points to the same _unionFindAssets template after it moved from line 939 to 947. No exemption was added.

## Checks
- See summary.md for the quick verification run and red-then-green.txt for the IPFS helper regression.
- API_HOST_PORT=32999 pnpm check:ethereum --local checked the 14 configured sample tokens and restrictions on the two shared contracts. See ethereum.log.
- Read the first two default pages per collection via GET explore/assets. Checked 560 results for chain, contract, unique token IDs per collection and image order. See pagination.log.
- Chromium at 1440×950 and 390×844 loaded all 14 logos and checks. Switched ranking periods and checked volume order, switched to sales and checked counts, expanded indexing, searched by OpenSea link and opened the token modal. No page overflow, page errors or sync requests. Azuki Elementals loaded 12 visible images on desktop and 4 on mobile out of 20 cards. See screenshots/.
- Chromium blocked IPFS responses and exercised Retry image without any POST. With all POSTs intercepted locally, the missing preview button produced one simulated 429 after the click and displayed the cooldown. No live sync request was sent.

## Scope
This follow-up covers presentation and read-only directory queries. The full suite in ../2026-12-13-ui-refresh predates this redesign. No new full fork, wallet transaction, production deployment, fault or migration run was made. Public image gateways and project hosts can still fail. Image URLs were present for 1,671 of 149,767 indexed NFTs at this snapshot. There was no metadata backfill.
