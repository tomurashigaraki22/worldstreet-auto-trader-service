import type { MarketKind, Side } from "../types.ts"
import type { TradeSigner } from "../signer.ts"

export interface VenueOrder {
  kind: MarketKind
  symbol: string
  side: Side
  size: number
  /** Worst acceptable price. */
  limitPrice: number
  reduceOnly: boolean
}

export interface VenueFill { filledSize: number; avgPrice: number; venueOrderId?: string }

export interface VenueAdapter {
  id: string
  placeOrder(signer: TradeSigner, order: VenueOrder): Promise<VenueFill>
}
