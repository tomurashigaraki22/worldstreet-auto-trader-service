/**
 * Delegated signers can place and cancel trades. They can never move money.
 * The allowlist is the second lock: on Hyperliquid an agent key cannot
 * withdraw anyway, but this service must not depend on that being true of
 * every venue it adds.
 */
const TRADE_ACTIONS = new Set(["order", "cancel", "cancelByCloid", "modify", "batchModify", "updateLeverage"])

export class ForbiddenActionError extends Error {
  constructor(type: string) {
    super(`Delegated signer refused action "${type}": trade-only`)
    this.name = "ForbiddenActionError"
  }
}

export interface TradeAction { type: string; [key: string]: unknown }

export interface RawSigner {
  address: string
  signAction(action: TradeAction, nonce: number): Promise<unknown>
}

export interface TradeSigner {
  address: string
  signTrade(action: TradeAction, nonce: number): Promise<unknown>
}

export function tradeOnly(inner: RawSigner): TradeSigner {
  return {
    address: inner.address,
    async signTrade(action, nonce) {
      if (!TRADE_ACTIONS.has(action.type)) throw new ForbiddenActionError(String(action.type))
      return inner.signAction(action, nonce)
    },
  }
}

/** Hyperliquid numbers spot markets from 10000; spot has no shorts. */
const isSpotAsset = (a: unknown) => typeof a === "number" && a >= 10000

/**
 * Third lock, used during a grant's wind-down: the key may only shrink
 * positions. Perp orders must be reduce-only; spot orders must be sells (a
 * spot sell can never open anything). Cancels are fine. Leverage changes are not.
 */
export function closeOnly(inner: TradeSigner): TradeSigner {
  return {
    address: inner.address,
    async signTrade(action, nonce) {
      if (action.type === "cancel" || action.type === "cancelByCloid") return inner.signTrade(action, nonce)
      const orders = action.type === "order" ? (action.orders as Array<{ a: unknown; b: unknown; r: unknown }> | undefined) : undefined
      if (!orders?.length) throw new ForbiddenActionError(`${String(action.type)} (close-only)`)
      for (const o of orders) {
        const closes = isSpotAsset(o.a) ? o.b === false : o.r === true
        if (!closes) throw new ForbiddenActionError("opening order (close-only)")
      }
      return inner.signTrade(action, nonce)
    },
  }
}

export interface SignerProvider {
  /** `closeOnly` returns a signer that can only reduce positions, and works during wind-down too. */
  get(signerRef: string, opts?: { closeOnly?: boolean }): Promise<TradeSigner>
}
