# Document scrolling and Lootex branding

## What changed and why
Collection pages now grow with the items grid or list. The site header and active cart stay reachable. Optional side panels have bounded height. Account pages retain their original scrolling. The header uses the [Lootex website](https://lootex.io/) wordmark saved locally. The browser icon uses the former repository mark from 7791f4c, also used in the company website footer. Named custom deployments keep their own header text.

## Invariants and decisions
No order or asset state transition, signing flow, metadata request or RPC endpoint changed. Documented the existing public RPC defaults in docs/ethereum.md.

## Checks
- See summary.md for quick verification and red-then-green.txt for the wheel regression.
- Playwright Chromium on localhost:33000 at 1531×750 and 390×844 checked page scrolling over cards and list rows, navbar position, horizontal overflow, tabs, logo home link and infinite loading to 40 unique tokens. See screenshots/.
- At 1280 and 360 px, opened filters, exercised the desktop activity panel or mobile sheet, loaded page two with scrollIntoViewIfNeeded and checked document scroll restoration after closing an NFT modal. No metadata sync POSTs.
- Added document scroll and nav assertions to the existing collection-controls infinite scroll step. A separate Chromium run covered those interactions on the Ethereum preview. The full wallet and fork suite was not rerun for this UI change.
