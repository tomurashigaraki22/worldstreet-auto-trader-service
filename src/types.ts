export type MarketKind = "spot" | "perp"
export type Side = "buy" | "sell"

/** A trade the leader just made, normalised across venues. */
export interface LeaderEvent {
  id: string
  leaderId: string
  venue: string
  kind: MarketKind
  symbol: string
  side: Side
  size: number
  price: number
  /** True when the leader's trade only reduces an existing position. */
  reduceOnly: boolean
  /** Leader's signed position in this market BEFORE the trade (perp short < 0). */
  leaderPositionBefore: number
  leaderEquityUsd: number
  leverage?: number
  ts: number
}

export type SizingMode =
  | { type: "proportional" }
  | { type: "fixed"; usdPerTrade: number }

export interface Subscription {
  id: string
  userId: string
  leaderId: string
  status: "active" | "paused" | "stopped"
  /** Money the follower dedicates to this leader. */
  allocationUsd: number
  sizing: SizingMode
  /** What to copy. */
  venues: string[]
  kinds: MarketKind[]
  /** Optional symbol allowlist; empty/undefined means every market. */
  symbols?: string[]
  maxLeverage: number
  maxOrderUsd: number
  maxSlippageBps: number
  /** Reference to the trade-only delegated signer for this user and venue. */
  signerRef: string
  createdAt: number
}

export interface Position {
  venue: string
  kind: MarketKind
  symbol: string
  /** Signed base size. */
  size: number
  /** Notional (USD) currently counted against the allocation. */
  notionalUsd: number
}

export type CopyStatus = "filled" | "skipped" | "failed"

export interface CopyOrder {
  id: string
  subscriptionId: string
  userId: string
  eventId: string
  status: CopyStatus
  reason?: string
  venue: string
  kind: MarketKind
  symbol: string
  side: Side
  size: number
  price: number
  ts: number
}
