import type { CopyOrder } from "./types.ts"

/** Taker fee on the venue's base tier; copied orders are IOC, so they always take. */
export const TAKER_FEE = 0.00045

export interface CopyPnl {
  /** Profit already locked in by closing (or reducing) copied positions. */
  realizedUsd: number
  /** What the copied positions still open are worth against their cost, at the latest price. */
  unrealizedUsd: number
  /** Estimated trading fees on every copied fill. */
  feesUsd: number
  /** realized + unrealized − fees. */
  totalUsd: number
  trades: number
  open: { symbol: string; size: number; entry: number; mark: number | null; pnl: number }[]
}

/**
 * Profit for one copy, from its own filled orders only (never the user's
 * other trades on the same account). Average-cost per market: adding to a
 * position moves the entry; reducing it realises (price − entry) × size;
 * flipping through zero realises the old side and opens the new one at the
 * fill price.
 */
export function copyPnl(orders: CopyOrder[], mids: Record<string, number | undefined>): CopyPnl {
  const fills = orders.filter((o) => o.status === "filled" && o.size > 0).sort((a, b) => a.ts - b.ts)
  const book = new Map<string, { size: number; entry: number }>()
  let realized = 0, fees = 0
  for (const f of fills) {
    const p = book.get(f.symbol) ?? { size: 0, entry: 0 }
    const delta = f.side === "buy" ? f.size : -f.size
    fees += f.size * f.price * TAKER_FEE
    if (p.size === 0 || Math.sign(p.size) === Math.sign(delta)) {
      // Opening or adding: new average entry.
      const size = p.size + delta
      p.entry = (Math.abs(p.size) * p.entry + Math.abs(delta) * f.price) / Math.abs(size)
      p.size = size
    } else {
      const closing = Math.min(Math.abs(delta), Math.abs(p.size))
      realized += closing * (f.price - p.entry) * Math.sign(p.size)
      const left = p.size + delta
      if (Math.abs(left) < 1e-12) { p.size = 0; p.entry = 0 }
      else if (Math.sign(left) === Math.sign(p.size)) p.size = left
      else { p.size = left; p.entry = f.price } // flipped: the rest opens at this price
    }
    book.set(f.symbol, p)
  }
  let unrealized = 0
  const open: CopyPnl["open"] = []
  for (const [symbol, p] of book) {
    if (Math.abs(p.size) < 1e-12) continue
    const mark = mids[symbol] ?? null
    const pnl = mark == null ? 0 : (mark - p.entry) * p.size
    unrealized += pnl
    open.push({ symbol, size: p.size, entry: p.entry, mark, pnl })
  }
  const round = (v: number) => Math.round(v * 100) / 100
  // Round the parts first so the total always equals what the parts show.
  const r = round(realized), u = round(unrealized), f = round(fees)
  return { realizedUsd: r, unrealizedUsd: u, feesUsd: f, totalUsd: round(r + u - f), trades: fills.length, open }
}
