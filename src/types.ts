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
  /** Most the delegate may hold open at once, all legs counted. */
  maxTotalUsd: number
  /** After revoke or expiry, hours the delegate may still close (never open) positions. */
  windDownHours: number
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
  /** Ms; starts the wind-down window. */
  revokedAt?: number
  createdAt: number
}

/** Funding-carry settings a user picks; every one is bounded by the signed grant. */
export interface CarryConfig {
  /** Enter only when funding has averaged at least this APR (0.1 = 10%) over the lookback. */
  minEntryApr: number
  /** Leave a pair when funding averages below this APR over the last few hours. */
  exitApr: number
  /** Skip entries when perp and spot prices are further apart than this. */
  maxBasisBps: number
  /** Most per pair, counting one leg (the pair holds twice this). */
  maxPairUsd: number
  maxSlippageBps: number
}

/** One hedged position: long the spot token, short the same size of perp. */
export interface CarryPair {
  coin: string
  spotToken: string
  spotSize: number
  /** Size of the perp short, as a positive number. */
  perpSize: number
  spotEntryUsd: number
  perpEntryUsd: number
  openedAt: number
}

export interface CarryBot {
  id: string
  userId: string
  signerRef: string
  /** Running opens and closes; stopping only closes; stopped does nothing. */
  status: "running" | "stopping" | "stopped"
  /** Money the bot may put to work, both legs counted. */
  allocationUsd: number
  /** Perp coins the bot may trade. */
  coins: string[]
  config: CarryConfig
  pairs: CarryPair[]
  /** Why the bot is stopping or stopped, in plain words. */
  stopReason?: string
  lastRunAt?: number
  lastNote?: string
  createdAt: number
}

export interface CarryOrder {
  id: string
  botId: string
  userId: string
  coin: string
  action: "open" | "close" | "rebalance"
  kind: MarketKind
  side: Side
  status: "filled" | "skipped" | "failed"
  reason?: string
  size: number
  price: number
  ts: number
}

/* ——— DCA and grid bots ——— */

/** Buy a fixed USD amount of one spot coin every so often. */
export interface DcaConfig {
  type: "dca"
  /** Spot token as the venue names it (UBTC, HYPE…). */
  symbol: string
  amountUsd: number
  intervalHours: number
  /** Stop after this many buys; unset = until stopped. */
  maxRuns?: number
  /** Skip a buy while the price is above this. */
  maxPrice?: number
  maxSlippageBps: number
}

/**
 * Long grid: resting buys below the price and sells above, `grids` gaps
 * between `lower` and `upper`. A filled buy is replaced by a sell one level
 * up; a filled sell by a buy one level down. Each round trip earns one gap.
 */
export interface GridConfig {
  type: "grid"
  kind: MarketKind
  symbol: string
  lower: number
  upper: number
  grids: number
  investmentUsd: number
  /** Perps only; 1 for spot. */
  leverage: number
  /** Stop (and close) if the price falls below this. */
  stopBelow?: number
  /** Close what the grid holds when it stops. */
  closeOnStop: boolean
}

export interface GridSlot { level: number; side: Side; size: number; oid: number; placedAt: number }

export interface TradingBot {
  id: string
  userId: string
  signerRef: string
  status: "starting" | "running" | "stopping" | "stopped"
  config: DcaConfig | GridConfig
  createdAt: number
  stopReason?: string
  lastRunAt?: number
  lastNote?: string
  // DCA progress
  runs?: number
  nextRunAt?: number
  spentUsd?: number
  boughtQty?: number
  // Grid state
  levels?: number[]
  slots?: GridSlot[]
  /** Base held by the grid (sum of filled buys minus sells). */
  heldQty?: number
  roundTrips?: number
  gridProfitUsd?: number
  /** Last fill time already processed (ms). */
  fillCursor?: number
}

export interface BotOrder {
  id: string
  botId: string
  userId: string
  kind: MarketKind
  symbol: string
  side: Side
  action: "buy" | "place" | "fill" | "cancel" | "close" | "skip"
  status: "filled" | "resting" | "cancelled" | "skipped" | "failed"
  reason?: string
  size: number
  price: number
  level?: number
  ts: number
}
