import type { LeaderEvent, Position, Subscription } from "./types.ts"

export const MIN_ORDER_USD = 10

export type Plan =
  | { ok: true; size: number; isClose: boolean }
  | { ok: false; reason: string }

/** Spot has no shorts, so a spot sell is always a close. */
export function isCloseTrade(e: LeaderEvent): boolean {
  return e.reduceOnly || (e.kind === "spot" && e.side === "sell")
}

/** Decide how much of a leader trade a follower copies, or why not. */
export function planCopy(sub: Subscription, e: LeaderEvent, position: Position | undefined, usedNotionalUsd: number): Plan {
  if (isCloseTrade(e)) {
    const held = position?.size ?? 0
    if (held === 0) return { ok: false, reason: "no position to close" }
    if ((held > 0) !== (e.side === "sell")) return { ok: false, reason: "close direction does not match position" }
    const fraction = e.leaderPositionBefore === 0 ? 1 : Math.min(1, e.size / Math.abs(e.leaderPositionBefore))
    return { ok: true, size: Math.abs(held) * fraction, isClose: true }
  }

  let notional: number
  if (sub.sizing.type === "fixed") notional = sub.sizing.usdPerTrade
  else {
    if (e.leaderEquityUsd <= 0) return { ok: false, reason: "leader equity unknown" }
    notional = e.size * e.price * (sub.allocationUsd / e.leaderEquityUsd)
  }
  const budget = sub.allocationUsd * (e.kind === "perp" ? sub.maxLeverage : 1)
  const remaining = budget - usedNotionalUsd
  notional = Math.min(notional, sub.maxOrderUsd, remaining)
  if (notional < MIN_ORDER_USD) return { ok: false, reason: remaining < MIN_ORDER_USD ? "allocation exhausted" : "below minimum order size" }
  return { ok: true, size: notional / e.price, isClose: false }
}
