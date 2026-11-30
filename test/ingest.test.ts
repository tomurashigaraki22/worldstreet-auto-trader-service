import { describe, expect, it } from "vitest"
import { CopyEngine } from "../src/engine.ts"
import { MemoryStore } from "../src/store.ts"
import { tradeOnly } from "../src/signer.ts"
import { HyperliquidFillIngestor, normalizeFills, type HlFill } from "../src/ingest/hyperliquid-fills.ts"
import type { Leader, Subscription } from "../src/types.ts"
import type { VenueOrder } from "../src/venues/types.ts"

const leader: Leader = { id: "L", venue: "hyperliquid", address: "0xlead", active: true, cursor: 1000 }
const fill = (o: Partial<HlFill> = {}): HlFill => ({ coin: "BTC", px: "50000", sz: "0.5", side: "B", time: 2000, startPosition: "0", dir: "Open Long", oid: 1, tid: 1, ...o })
const resolve = (c: string) => (c.startsWith("@") ? { kind: "spot" as const, symbol: "HYPE" } : { kind: "perp" as const, symbol: c })

describe("normalizeFills", () => {
  it("merges the pieces of one order with a size-weighted price", () => {
    const [e, ...rest] = normalizeFills(leader, [fill({ tid: 1, sz: "0.25", px: "50000" }), fill({ tid: 2, sz: "0.75", px: "50400" })], 1e5, resolve)
    expect(rest).toHaveLength(0)
    expect(e).toMatchObject({ size: 1, side: "buy", reduceOnly: false, leaderPositionBefore: 0 })
    expect(e.price).toBeCloseTo(50300)
  })
  it("marks closes reduce-only", () => {
    const [e] = normalizeFills(leader, [fill({ dir: "Close Long", side: "A", startPosition: "2" })], 1e5, resolve)
    expect(e).toMatchObject({ reduceOnly: true, side: "sell", leaderPositionBefore: 2 })
  })
  it("splits a flip into a close and an open", () => {
    const [c, o] = normalizeFills(leader, [fill({ dir: "Long > Short", side: "A", sz: "3", startPosition: "2" })], 1e5, resolve)
    expect(c).toMatchObject({ size: 2, reduceOnly: true })
    expect(o).toMatchObject({ size: 1, reduceOnly: false, leaderPositionBefore: 0 })
    expect(c.id).not.toBe(o.id)
  })
  it("maps spot pairs and drops unknown coins", () => {
    expect(normalizeFills(leader, [fill({ coin: "@107", dir: "Buy" })], 1, resolve)[0]).toMatchObject({ kind: "spot", symbol: "HYPE", reduceOnly: false })
    expect(normalizeFills(leader, [fill()], 1, () => undefined)).toEqual([])
  })
})

describe("ingestor end to end", () => {
  const sub: Subscription = { id: "s", userId: "u", leaderId: "L", status: "active", allocationUsd: 1000, sizing: { type: "proportional" }, venues: ["hyperliquid"], kinds: ["perp", "spot"], maxLeverage: 2, maxOrderUsd: 5000, maxSlippageBps: 100, signerRef: "r", createdAt: 0 }
  function build(fills: HlFill[], cursor?: number, spotMeta: unknown = { universe: [], tokens: [] }) {
    const placed: VenueOrder[] = []
    const store = new MemoryStore()
    const engine = new CopyEngine(store, { get: async () => tradeOnly({ address: "0x", signAction: async () => "s" }) }, [{ id: "hyperliquid", placeOrder: async (_s, o) => { placed.push(o); return { filledSize: o.size, avgPrice: o.limitPrice } } }], { authorize: async () => ({ ok: true as const, release: async () => {} }) })
    const fetchMock = (async (_u: string, init: any) => {
      const b = JSON.parse(init.body)
      if (b.type === "userFillsByTime") return Response.json(fills.filter((f) => f.time >= b.startTime))
      if (b.type === "clearinghouseState") return Response.json({ marginSummary: { accountValue: "90000" } })
      if (b.type === "spotClearinghouseState") return Response.json({ balances: [{ coin: "USDC", total: "10000" }] })
      return Response.json(spotMeta)
    }) as unknown as typeof fetch
    const ing = new HyperliquidFillIngestor(store, engine, { fetch: fetchMock, now: () => 5000 })
    return { store, ing, placed, ready: async () => { await store.saveSubscription(sub); await store.saveLeader({ ...leader, cursor }) } }
  }

  it("copies new fills, sizing against leader equity, and advances the cursor", async () => {
    const t = build([fill()], 1000)
    await t.ready()
    await t.ing.pollOnce()
    expect(t.placed).toHaveLength(1)
    expect(t.placed[0].size).toBeCloseTo(0.5 * (1000 / 100000)) // equity 90k + 10k
    expect((await t.store.getLeader("L"))?.cursor).toBe(2000)
    await t.ing.pollOnce() // same fill re-served from the inclusive cursor
    expect(t.placed).toHaveLength(1)
  })
  it("keeps copying when spot pairs name tokens by an index that isn't their list position", async () => {
    // Live spotMeta has gaps: token indexes run past the list length and some pairs point at missing tokens.
    const meta = { tokens: [{ name: "USDC", index: 0 }, { name: "HYPE", index: 150 }], universe: [{ name: "@107", tokens: [150, 0] }, { name: "@999", tokens: [999, 0] }] }
    const t = build([fill(), fill({ coin: "@107", oid: 2, tid: 2 })], 1000, meta)
    await t.ready()
    await t.ing.pollOnce()
    expect(t.placed.map((o) => o.symbol).sort()).toEqual(["BTC", "HYPE"])
  })
  it("copies a pushed fill once, and the backup sweep doesn't copy it again", async () => {
    const t = build([fill()], 1000)
    await t.ready()
    await t.ing.processFills((await t.store.getLeader("L"))!, [fill()])
    expect(t.placed).toHaveLength(1)
    await t.ing.pollOnce()
    expect(t.placed).toHaveLength(1)
  })
  it("ignores pushed fills from before the cursor", async () => {
    const t = build([], 3000)
    await t.ready()
    await t.ing.processFills((await t.store.getLeader("L"))!, [fill({ time: 2000 })])
    expect(t.placed).toHaveLength(0)
  })
  it("never copies history: the first poll only plants the cursor", async () => {
    const t = build([fill({ time: 10 })], undefined)
    await t.ready()
    await t.ing.pollOnce()
    expect(t.placed).toHaveLength(0)
    expect((await t.store.getLeader("L"))?.cursor).toBe(5000)
  })
})
