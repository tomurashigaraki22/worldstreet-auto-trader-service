# worldstreet-copy-trading

Isolated copy-trading service. Venue-agnostic: a `VenueAdapter` per exchange (Hyperliquid spot + perps today).

- `src/engine.ts` fans each leader trade out to active followers (idempotent, failure-isolated).
- `src/sizing.ts` allocation, proportional/fixed sizing, leverage and order caps, proportional closes.
- `src/signer.ts` trade-only signer: only order/cancel/modify/updateLeverage; withdrawals/transfers/approveAgent throw.
- `src/api.ts` HTTP API (bearer service token + `x-user-id` from the dashboard proxy).

Not done yet: Mongo store, leader-fill ingestion (feed `/internal/leader-events`), signer ciphertext lookup, dashboard UI.
