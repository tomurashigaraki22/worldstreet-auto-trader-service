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

/** What the carry bot needs from a venue beyond placing orders. */
export interface CarryVenue extends VenueAdapter {
  updateLeverage(signer: TradeSigner, coin: string, leverage: number, isCross: boolean): Promise<void>
  szDecimals(kind: MarketKind, symbol: string): Promise<number | undefined>
}

export interface RestingResult { oid: number; filled?: { size: number; avgPrice: number } }
export interface OpenOrder { oid: number; coin: string; side: Side; price: number; size: number }
export interface Fill { oid: number; coin: string; side: Side; price: number; size: number; time: number }

/** What the DCA and grid bots need beyond IOC orders. */
export interface BotVenue extends CarryVenue {
  /** Mid price of a market (spot token or perp coin). */
  mid(kind: MarketKind, symbol: string): Promise<number | undefined>
  /** The venue's own name for the market's book (perp coin, or "@107" for spot). */
  coinOf(kind: MarketKind, symbol: string): Promise<string | undefined>
  /** A good-till-cancelled limit order. */
  placeResting(signer: TradeSigner, order: { kind: MarketKind; symbol: string; side: Side; size: number; price: number; reduceOnly: boolean }): Promise<RestingResult>
  cancel(signer: TradeSigner, kind: MarketKind, symbol: string, oid: number): Promise<void>
  openOrders(address: string): Promise<OpenOrder[]>
  fillsSince(address: string, sinceMs: number): Promise<Fill[]>
}
