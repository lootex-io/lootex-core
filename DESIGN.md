# Design

## Source of truth
Active as of 2026-12-13. The owner selected [Lootex Browse](https://lootex-browse.vercel.app/) as the visual reference. Reviewed its desktop and phone rankings and project pages alongside the client layout, collection browser, wallet controls and earlier screenshots in `verification/evidence/2026-12-13-ui-refresh/screenshots`. This is the first design brief in this checkout.

## Brand
Use the pink Lootex wordmark from the [company homepage](https://lootex.io/) in the header and its compact black mark in the browser tab. Keep the surrounding interface monochrome. Retain operator branding and the configured network.

## Product goals
Compare collections by volume, inspect items and understand the difference between indexed ownership and available media.

## Personas and jobs
Collectors compare activity and open a project. Traders check prices and act on local orders. Builders check ingestion progress and understand missing data.

## Information architecture
A shared header offers home, search and wallet access. Home and Collections share rankings. Project pages lead with identity, market context and inventory. Keep filters, offers, activity and account actions reachable.

## Design principles
Give numbers stable columns and names room. Prefer a single hierarchy to nested cards. Keep technical detail one disclosure away. Use actual data and label its source.

## Visual language
White canvas, charcoal type, gray labels, light separators and blue verification checks. Use Lato in regular, bold and black. Aim for a 64px header, 60px ranking rows, 36px logos and 12px grid gaps. Use pills for controls and soft corners for media.

## Components
Rankings offer volume and sale count over 1, 7 or 30 days. Collection headers pair a cover with a square logo. Token cards show genuine artwork or an explicit media state. Preserve local transaction prices.

## Accessibility
Use native links and buttons, keyboard focus, accessible names for icons, pressed states, table headers and text alongside status colors.

## Responsive behavior
Center content near 1248px. At phone widths use 16px gutters, compact search, a single ranking metric and two NFT columns. Scroll the full collection document under the sticky site navigation. Let the banner, stats, controls and NFT rows move together. Only optional side panels have their own height limit.

## Interaction states
Distinguish loading, empty, unavailable and zero. Separate absent metadata from an image request failure. Hard Refresh is an explicit user action. Browsing must never start token metadata refreshes.

## Content voice
Short English labels, precise units, clear recovery actions. A blue check means a curated contract in this marketplace.

## Implementation constraints
Reuse Next, Tailwind, React Query and the URL safety helpers. OpenSea provides optional external market and project data. Do not invent changes or substitute a logo for a token image.

## Open questions
The reference includes change percentages. Defer that column until comparable historical observations exist.
