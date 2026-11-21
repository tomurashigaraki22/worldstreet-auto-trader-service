# worldstreet-copy-trading

Isolated copy-trading service. Venue-agnostic: a `VenueAdapter` per exchange (Hyperliquid spot + perps today).

- `src/engine.ts` fans each leader trade out to active followers (idempotent, failure-isolated).
- `src/sizing.ts` allocation, proportional/fixed sizing, leverage and order caps, proportional closes.
- `src/delegation.ts` trade delegation: the user's wallet signs an EIP-712 grant (venue, kinds, symbols, order/daily/leverage caps, expiry, scope `trade-only`). The service holds the delegate key and checks the grant before every order; revoke is also signed and immediate. A `VenueAttachment` proves the venue itself bars the delegate from moving funds.
- `src/signer.ts` second lock: only order/cancel/modify/updateLeverage can be signed; withdrawals/transfers/approveAgent throw.
- `src/api.ts` HTTP API (bearer service token + `x-user-id` from the dashboard proxy).

Flow: `POST /delegations` -> user signs `typedData` client-side (uint256 fields are decimal strings; convert to bigint) and approves the delegate address on the venue -> `POST /delegations/:id/activate {signature}` -> subscribe with `signerRef` = delegationId. Revoke: `POST /delegations/:id/revoke {signature}` over the `Revocation` type.

## Funding-carry bot

`src/carry.ts`: long the spot token, short the same size of perp at 1x isolated, collect hourly funding. Markets: BTC/UBTC, ETH/UETH, SOL/USOL, HYPE (`src/markets.ts`).

- Enters only when funding averaged >= `minEntryApr` (default 10%) over 72h, >= 75% of hours positive, positive now, and spot/perp within `maxBasisBps`. One pair per pass.
- Leaves on: 8h funding below `exitApr` (default 0), short within 25% of liquidation, hedge lost. Closes the short first, then the spot.
- A failed or partial short is never left unhedged: the spot is sold back or trimmed.
- Runs under a delegation like copy trading. Grants now also sign `maxTotalUsd` (most open at once) and `windDownHours`: after revoke or expiry the key can only close, through a close-only signer (`closeOnly` in `src/signer.ts`), until the window ends.
- The user moves USDC into both their spot and futures balances; the bot can't (transfers are not trade actions).

API: `GET /carry/markets`, `POST /carry-bots {signerRef, allocationUsd, coins?, config?}`, `GET /carry-bots`, `GET /carry-bots/:id`, `POST /carry-bots/:id/stop`. The trading loop runs only with `CARRY_ENABLED=1` (`CARRY_INTERVAL_MS`, default 5 min).

Not done yet: dashboard UI and proxy route.
