import { describe, expect, it } from "vitest"
import { copyPnl, TAKER_FEE } from "../src/copy-pnl.ts"
import type { CopyOrder } from "../src/types.ts"

let t = 0
const o = (symbol: string, side: "buy" | "sell", size: number, price: number, status: CopyOrder["status"] = "filled"): CopyOrder =>
  ({ id: String(++t), subscriptionId: "s", userId: "u", eventId: String(t), status, venue: "hyperliquid", kind: "perp", symbol, side, size, price, ts: t })

describe("profit for one copy", () => {
  it("realises a long that was opened and closed", () => {
    const r = copyPnl([o("BTC", "buy", 0.1, 100_000), o("BTC", "sell", 0.1, 101_000)], {})
    expect(r.realizedUsd).toBe(100)
    expect(r.unrealizedUsd).toBe(0)
    expect(r.feesUsd).toBe(Math.round((10_000 + 10_100) * TAKER_FEE * 100) / 100) // rounded to the cent
    expect(r.totalUsd).toBeCloseTo(100 - r.feesUsd, 2)
    expect(r.open).toEqual([])
  })
  it("averages the entry when adding, and values what is still open", () => {
    const r = copyPnl([o("ETH", "buy", 1, 3_000), o("ETH", "buy", 1, 3_200)], { ETH: 3_300 })
    expect(r.open[0]).toMatchObject({ symbol: "ETH", size: 2, entry: 3_100, mark: 3_300 })
    expect(r.unrealizedUsd).toBe(400)
  })
  it("handles shorts and partial closes", () => {
    const r = copyPnl([o("SOL", "sell", 10, 200), o("SOL", "buy", 4, 190)], { SOL: 180 })
    expect(r.realizedUsd).toBe(40) // 4 × (200 − 190)
    expect(r.unrealizedUsd).toBe(120) // 6 left short × (200 − 180)
  })
  it("flips through zero at the fill price", () => {
    const r = copyPnl([o("BTC", "buy", 1, 100), o("BTC", "sell", 3, 110)], { BTC: 105 })
    expect(r.realizedUsd).toBe(10)
    expect(r.open[0]).toMatchObject({ size: -2, entry: 110 })
    expect(r.unrealizedUsd).toBe(10) // short 2 from 110, now 105
  })
  it("ignores skipped and failed orders", () => {
    const r = copyPnl([o("BTC", "buy", 1, 100, "skipped"), o("BTC", "buy", 1, 100, "failed")], { BTC: 200 })
    expect(r).toMatchObject({ realizedUsd: 0, unrealizedUsd: 0, feesUsd: 0, trades: 0 })
  })
})
