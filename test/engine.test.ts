import { describe, expect, it } from "vitest"
import { CopyEngine } from "../src/engine.ts"
import { MemoryStore } from "../src/store.ts"
import { ForbiddenActionError, tradeOnly } from "../src/signer.ts"
import { formatPrice, HyperliquidAdapter } from "../src/venues/hyperliquid.ts"
import { parseSubscription } from "../src/api.ts"
import type { VenueAdapter, VenueOrder } from "../src/venues/types.ts"
import type { LeaderEvent, Subscription } from "../src/types.ts"

const allowAll = { authorize: async () => ({ ok: true as const, release: async () => {} }) }
const signer = tradeOnly({ address: "0xabc", signAction: async () => "sig" })
const signers = { get: async () => signer }
const placed: VenueOrder[] = []
const venue: VenueAdapter = { id: "hyperliquid", placeOrder: async (_s, o) => { placed.push(o); return { filledSize: o.size, avgPrice: o.limitPrice } } }

const sub = (o: Partial<Subscription> = {}): Subscription => ({ id: "s1", userId: "u1", leaderId: "L", status: "active", allocationUsd: 1000, sizing: { type: "proportional" }, venues: ["hyperliquid"], kinds: ["spot", "perp"], maxLeverage: 2, maxOrderUsd: 5000, maxSlippageBps: 100, signerRef: "r", createdAt: 0, ...o })
const ev = (o: Partial<LeaderEvent> = {}): LeaderEvent => ({ id: "e1", leaderId: "L", venue: "hyperliquid", kind: "perp", symbol: "BTC", side: "buy", size: 1, price: 50000, reduceOnly: false, leaderPositionBefore: 0, leaderEquityUsd: 100000, ts: 0, ...o })

async function setup(s = sub()) {
  placed.length = 0
  const store = new MemoryStore()
  await store.saveSubscription(s)
  return { store, engine: new CopyEngine(store, signers, [venue], allowAll) }
}

describe("copy engine", () => {
  it("scales a perp open by allocation / leader equity", async () => {
    const { engine } = await setup()
    const [o] = await engine.handleLeaderEvent(ev())
    expect(o.status).toBe("filled")
    expect(placed[0].size).toBeCloseTo(0.01) // $500 notional of $1000 alloc
    expect(placed[0].limitPrice).toBeCloseTo(50500) // buy bounded 1% above
  })
  it("is idempotent per event", async () => {
    const { engine } = await setup()
    await engine.handleLeaderEvent(ev())
    expect(await engine.handleLeaderEvent(ev())).toEqual([])
    expect(placed).toHaveLength(1)
  })
  it("respects kind and symbol filters", async () => {
    const { engine } = await setup(sub({ kinds: ["spot"], symbols: ["ETH"] }))
    expect(await engine.handleLeaderEvent(ev())).toEqual([])
    expect(placed).toHaveLength(0)
  })
  it("caps exposure at allocation x max leverage", async () => {
    const { engine } = await setup(sub({ sizing: { type: "fixed", usdPerTrade: 1500 } }))
    await engine.handleLeaderEvent(ev({ id: "a" }))
    const [second] = await engine.handleLeaderEvent(ev({ id: "b" }))
    expect(placed[1].size * 50000).toBeCloseTo(485) // 2000 budget - 1515 used (first fill at 50500)
    expect(second.status).toBe("filled")
    const [third] = await engine.handleLeaderEvent(ev({ id: "c" }))
    expect(third.status).toBe("skipped")
    expect(third.reason).toBe("allocation exhausted")
  })
  it("closes the same fraction of the follower position", async () => {
    const { engine } = await setup()
    await engine.handleLeaderEvent(ev({ id: "open" }))
    const [c] = await engine.handleLeaderEvent(ev({ id: "close", side: "sell", size: 0.5, reduceOnly: true, leaderPositionBefore: 1 }))
    expect(c.status).toBe("filled")
    expect(placed[1].size).toBeCloseTo(0.005)
    expect(placed[1].reduceOnly).toBe(true)
  })
  it("skips a close when the follower holds nothing", async () => {
    const { engine } = await setup()
    const [c] = await engine.handleLeaderEvent(ev({ side: "sell", reduceOnly: true, leaderPositionBefore: 1 }))
    expect(c.status).toBe("skipped")
  })
  it("treats a spot sell as a close and never shorts", async () => {
    const { engine } = await setup()
    const [c] = await engine.handleLeaderEvent(ev({ kind: "spot", side: "sell", leaderPositionBefore: 2 }))
    expect(c.status).toBe("skipped")
    expect(placed).toHaveLength(0)
  })
  it("isolates a failing follower", async () => {
    placed.length = 0
    const store = new MemoryStore()
    await store.saveSubscription(sub({ id: "bad", signerRef: "bad" }))
    await store.saveSubscription(sub({ id: "good" }))
    const engine = new CopyEngine(store, { get: async (r) => { if (r === "bad") throw new Error("no key"); return signer } }, [venue], allowAll)
    const out = await engine.handleLeaderEvent(ev())
    expect(out.map((o) => o.status).sort()).toEqual(["failed", "filled"])
  })
  it("ignores paused subscriptions", async () => {
    const { engine } = await setup(sub({ status: "paused" }))
    expect(await engine.handleLeaderEvent(ev())).toEqual([])
  })
})

describe("trade-only signer", () => {
  it("signs orders but refuses anything that moves money", async () => {
    await expect(signer.signTrade({ type: "order" }, 1)).resolves.toBe("sig")
    for (const type of ["withdraw3", "usdSend", "spotSend", "approveAgent", "sendAsset", "vaultTransfer"])
      await expect(signer.signTrade({ type }, 1)).rejects.toBeInstanceOf(ForbiddenActionError)
  })
})

describe("hyperliquid adapter", () => {
  it("formats prices to 5 sig figs and size decimals", () => {
    expect(formatPrice(50500.123, 5, "perp")).toBe("50500")
    expect(formatPrice(1.234567, 2, "perp")).toBe("1.2346")
  })
  it("builds an IOC order and parses the fill", async () => {
    const calls: any[] = []
    const fetchMock = (async (url: string, init: any) => {
      const body = JSON.parse(init.body)
      calls.push({ url, body })
      if (body.type === "meta") return Response.json({ universe: [{ name: "BTC", szDecimals: 5 }] })
      if (body.type === "spotMeta") return Response.json({ universe: [], tokens: [] })
      return Response.json({ status: "ok", response: { data: { statuses: [{ filled: { totalSz: "0.01", avgPx: "50400", oid: 7 } }] } } })
    }) as unknown as typeof fetch
    const fill = await new HyperliquidAdapter({ fetch: fetchMock, now: () => 123 }).placeOrder(signer, { kind: "perp", symbol: "BTC", side: "buy", size: 0.0100001, limitPrice: 50500, reduceOnly: false })
    expect(fill).toEqual({ filledSize: 0.01, avgPrice: 50400, venueOrderId: "7" })
    const ex = calls.find((c) => c.url.endsWith("/exchange")).body
    expect(ex.action.orders[0]).toMatchObject({ a: 0, b: true, p: "50500", s: "0.01", r: false, t: { limit: { tif: "Ioc" } } })
    expect(ex.nonce).toBe(123)
  })
})

describe("subscription validation", () => {
  it("rejects bad input and defaults the rest", () => {
    expect(parseSubscription({ leaderId: "L", signerRef: "r", allocationUsd: 5 })).toBe("allocationUsd must be >= 10")
    const ok = parseSubscription({ leaderId: "L", signerRef: "r", allocationUsd: 100 })
    expect(ok).toMatchObject({ kinds: ["spot", "perp"], venues: ["hyperliquid"], maxLeverage: 3 })
  })
})
