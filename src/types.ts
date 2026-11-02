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

export interface Leader {
  id: string
  venue: string
  /** On-chain address whose fills are mirrored. */
  address: string
  displayName?: string
  active: boolean
  /** Fill time (ms) already ingested; only later fills are copied. Unset until first poll. */
  cursor?: number
}

/** What the user's signature authorises. Everything here is part of the signed message. */
export interface GrantTerms {
  kinds: MarketKind[]
  /** Empty means every market of the allowed kinds. */
  symbols: string[]
  maxOrderUsd: number
  maxLeverage: number
  maxDailyNotionalUsd: number
  /** Unix seconds. */
  expiresAt: number
}

/** A delegation: one trade-only delegate key plus the user-signed terms it runs under. */
export interface SignerRecord {
  /** Also the delegationId inside the signed message. */
  ref: string
  userId: string
  venue: string
  /** The user's own account that signed the grant (the delegator). */
  masterAddress: string
  agentAddress: string
  /** Encrypted delegate key; never leaves the service. */
  ciphertext: string
  status: "pending" | "active" | "revoked"
  grant: GrantTerms
  signature?: string
  createdAt: number
}
