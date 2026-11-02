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

export interface SignerProvider {
  get(signerRef: string): Promise<TradeSigner>
}
