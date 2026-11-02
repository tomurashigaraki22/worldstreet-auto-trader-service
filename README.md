# worldstreet-copy-trading

Isolated copy-trading service. Venue-agnostic: a `VenueAdapter` per exchange (Hyperliquid spot + perps today).

- `src/engine.ts` fans each leader trade out to active followers (idempotent, failure-isolated).
- `src/sizing.ts` allocation, proportional/fixed sizing, leverage and order caps, proportional closes.
- `src/delegation.ts` trade delegation: the user's wallet signs an EIP-712 grant (venue, kinds, symbols, order/daily/leverage caps, expiry, scope `trade-only`). The service holds the delegate key and checks the grant before every order; revoke is also signed and immediate. A `VenueAttachment` proves the venue itself bars the delegate from moving funds.
- `src/signer.ts` second lock: only order/cancel/modify/updateLeverage can be signed; withdrawals/transfers/approveAgent throw.
- `src/api.ts` HTTP API (bearer service token + `x-user-id` from the dashboard proxy).

Flow: `POST /delegations` -> user signs `typedData` client-side (uint256 fields are decimal strings; convert to bigint) and approves the delegate address on the venue -> `POST /delegations/:id/activate {signature}` -> subscribe with `signerRef` = delegationId. Revoke: `POST /delegations/:id/revoke {signature}` over the `Revocation` type.

Not done yet: dashboard UI and proxy route.
