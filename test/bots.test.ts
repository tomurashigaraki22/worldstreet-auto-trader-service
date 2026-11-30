import { describe, expect, it } from "vitest"
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts"
import { MemoryStore } from "../src/store.ts"
import { DelegationService, type VenueAttachment } from "../src/delegation.ts"
import { HyperliquidAgentSigners } from "../src/venues/agent-signer.ts"
import { BotEngine, counterOrder, gridLevels, initialPlan, parseBot, perOrderUsd, SPOT_FEE_BUFFER } from "../src/bots.ts"
import type { BotVenue, Fill, OpenOrder } from "../src/venues/types.ts"
import type { GridConfig, TradingBot } from "../src/types.ts"

const masterKey = Buffer.alloc(32, 9)
const user = privateKeyToAccount(generatePrivateKey())
const terms = { kinds: ["spot" as const, "perp" as const], symbols: [], maxOrderUsd: 500, maxLeverage: 5, maxDailyNotionalUsd: 20_000, maxTotalUsd: 5000, windDownHours: 24, expiresInDays: 30 }

async function signGrant(td: any) {
  const m = td.message
  return user.signTypedData({ domain: td.domain, types: td.types, primaryType: "Delegation", message: { ...m, maxOrderUsd: BigInt(m.maxOrderUsd), maxLeverage: BigInt(m.maxLeverage), maxDailyNotionalUsd: BigInt(m.maxDailyNotionalUsd), maxTotalUsd: BigInt(m.maxTotalUsd), windDownHours: BigInt(m.windDownHours), expiresAt: BigInt(m.expiresAt) } })
}

/** A fake exchange with a resting book: tests move the price and fill what it crosses. */
async function world(price = 100) {
  const clock = { t: 1_800_000_000_000 }
  const store = new MemoryStore()
  const attach: VenueAttachment = { venue: "hyperliquid", verify: async () => true }
  const svc = new DelegationService(store, masterKey, [attach], () => clock.t)
  const p = await svc.prepare("u1", { masterAddress: user.address, venue: "hyperliquid", terms })
  await svc.activate("u1", p.delegationId, await signGrant(p.typedData))
  const st = { price, oid: 100, open: [] as (OpenOrder & { reduceOnly: boolean })[], fills: [] as Fill[], iocs: [] as { side: string; size: number }[], cancels: [] as number[], leverage: [] as number[] }
  const venue: BotVenue = {
    id: "hyperliquid",
    szDecimals: async () => 4,
    coinOf: async (kind, s) => (kind === "spot" ? `@${s}` : s),
    mid: async () => st.price,
    updateLeverage: async (signer, _c, lev) => { await signer.signTrade({ type: "updateLeverage", asset: 0, isCross: false, leverage: lev }, 1); st.leverage.push(lev) },
    placeOrder: async (signer, o) => {
      await signer.signTrade({ type: "order", orders: [{ a: o.kind === "spot" ? 10_001 : 0, b: o.side === "buy", r: o.kind === "perp" && o.reduceOnly }] }, 1)
      st.iocs.push({ side: o.side, size: o.size })
      return { filledSize: o.size, avgPrice: st.price }
    },
    placeResting: async (signer, o) => {
      await signer.signTrade({ type: "order", orders: [{ a: o.kind === "spot" ? 10_001 : 0, b: o.side === "buy", r: o.reduceOnly }] }, 1)
      const oid = ++st.oid
      st.open.push({ oid, coin: o.kind === "spot" ? `@${o.symbol}` : o.symbol, side: o.side, price: o.price, size: o.size, reduceOnly: o.reduceOnly })
      return { oid }
    },
    cancel: async (signer, _k, _s, oid) => { await signer.signTrade({ type: "cancel", cancels: [{ a: 0, o: oid }] }, 1); st.cancels.push(oid); st.open = st.open.filter((o) => o.oid !== oid) },
    openOrders: async () => st.open.map(({ reduceOnly, ...o }) => o),
    fillsSince: async (_a, since) => st.fills.filter((f) => f.time >= since),
  }
  /** Move the price; resting orders it crosses fill. */
  const moveTo = (px: number) => {
    clock.t += 60_000
    for (const o of [...st.open]) {
      if ((o.side === "buy" && px <= o.price) || (o.side === "sell" && px >= o.price)) {
        st.fills.push({ oid: o.oid, coin: o.coin, side: o.side, price: o.price, size: o.size, time: clock.t })
        st.open = st.open.filter((x) => x.oid !== o.oid)
      }
    }
    st.price = px
  }
  const signers = new HyperliquidAgentSigners((r, o) => svc.ciphertextFor(r, o), masterKey)
  const engine = new BotEngine(store, svc, signers, venue, () => clock.t)
  return { clock, store, svc, p, st, engine, moveTo }
}

const grid = (o: Partial<GridConfig> = {}): GridConfig => ({ type: "grid", kind: "spot", symbol: "HYPE", lower: 90, upper: 110, grids: 4, investmentUsd: 400, leverage: 1, closeOnStop: true, ...o })

describe("grid maths", () => {
  it("spaces levels evenly and spreads money over the gaps", () => {
    expect(gridLevels(90, 110, 4)).toEqual([90, 95, 100, 105, 110])
    expect(perOrderUsd(grid())).toBe(100)
    expect(perOrderUsd(grid({ kind: "perp", leverage: 3 }))).toBe(300)
  })
  it("buys below the price, sells above it, nothing at the level nearest the price", () => {
    const plan = initialPlan(gridLevels(90, 110, 4), 101, 100, "perp")
    expect(plan.buys.map((b) => b.level)).toEqual([0, 1])
    expect(plan.sells.map((s) => s.level)).toEqual([3, 4])
    // A sell is sized as the coin a buy one level lower would have bought.
    expect(plan.sells[0].size).toBeCloseTo(100 / 100)
    expect(plan.preBuy).toBeCloseTo(100 / 100 + 100 / 105)
  })
  it("replaces a filled buy with a sell one level up, and a filled sell with a buy one level down", () => {
    const L = gridLevels(90, 110, 4)
    expect(counterOrder({ level: 1, side: "buy", size: 1, oid: 1, placedAt: 0 }, L, 100, "perp")).toEqual({ level: 2, side: "sell", size: 1 })
    expect(counterOrder({ level: 3, side: "sell", size: 1, oid: 1, placedAt: 0 }, L, 100, "perp")).toEqual({ level: 2, side: "buy", size: 100 / 100 })
    expect(counterOrder({ level: 4, side: "buy", size: 1, oid: 1, placedAt: 0 }, L, 100, "perp")).toBeUndefined()
    expect(counterOrder({ level: 1, side: "buy", size: 1, oid: 1, placedAt: 0 }, L, 100, "spot")!.size).toBeCloseTo(1 - SPOT_FEE_BUFFER)
  })
})

describe("parseBot", () => {
  it("keeps bots inside the signed grant", async () => {
    const { store, p } = await world()
    const signer = await store.getSigner(p.delegationId)
    expect(parseBot({ type: "dca", symbol: "UBTC", amountUsd: 50, intervalHours: 24 }, signer, "u1")).toMatchObject({ config: { type: "dca", amountUsd: 50 } })
    expect(parseBot({ type: "dca", symbol: "UBTC", amountUsd: 900, intervalHours: 24 }, signer, "u1")).toMatch(/amountUsd/)
    expect(parseBot({ type: "dca", symbol: "UBTC", amountUsd: 50, intervalHours: 24 }, signer, "someone-else")).toMatch(/not an active delegation/)
    expect(parseBot({ type: "grid", symbol: "HYPE", lower: 90, upper: 110, grids: 50, investmentUsd: 400 }, signer, "u1")).toMatch(/each grid order would be/)
    expect(parseBot({ type: "grid", kind: "perp", symbol: "BTC", lower: 90, upper: 110, grids: 4, investmentUsd: 400, leverage: 9 }, signer, "u1")).toMatch(/leverage/)
    expect(parseBot({ type: "grid", symbol: "HYPE", lower: 110, upper: 90, grids: 4, investmentUsd: 400 }, signer, "u1")).toMatch(/upper must be above/)
  })
})

describe("DCA bot", () => {
  it("buys on schedule, skips above the price limit, and stops after the last run", async () => {
    const w = await world(100)
    const bot: TradingBot = { id: "d1", userId: "u1", signerRef: w.p.delegationId, status: "starting", createdAt: w.clock.t, config: { type: "dca", symbol: "UBTC", amountUsd: 50, intervalHours: 24, maxRuns: 2, maxPrice: 120, maxSlippageBps: 50 } }
    await w.store.saveBot(bot)
    await w.engine.runAll()
    let b = (await w.store.getBot("d1"))!
    expect(b.runs).toBe(1); expect(b.boughtQty).toBeCloseTo(0.5); expect(w.st.iocs).toHaveLength(1)
    // Not due yet: nothing happens.
    w.clock.t += 3_600_000; await w.engine.runAll()
    expect(w.st.iocs).toHaveLength(1)
    // Due, but the price is above the limit: skipped, rescheduled.
    w.st.price = 130; w.clock.t += 24 * 3_600_000; await w.engine.runAll()
    b = (await w.store.getBot("d1"))!
    expect(b.runs).toBe(1); expect(b.lastNote).toMatch(/above your limit/)
    // Due and in range: second and final buy.
    w.st.price = 100; w.clock.t += 24 * 3_600_000; await w.engine.runAll()
    b = (await w.store.getBot("d1"))!
    expect(b.runs).toBe(2); expect(b.status).toBe("stopped"); expect(b.stopReason).toBe("Finished all buys")
  })

  it("stops buying once the permission is revoked", async () => {
    const w = await world(100)
    await w.store.saveBot({ id: "d2", userId: "u1", signerRef: w.p.delegationId, status: "running", runs: 0, nextRunAt: 0, createdAt: 0, config: { type: "dca", symbol: "UBTC", amountUsd: 50, intervalHours: 24, maxSlippageBps: 50 } })
    const rec = (await w.store.getSigner(w.p.delegationId))!
    await w.store.saveSigner({ ...rec, status: "revoked", revokedAt: w.clock.t })
    await w.engine.runAll()
    const b = (await w.store.getBot("d2"))!
    expect(w.st.iocs).toHaveLength(0)
    expect(b.status).toBe("stopped")
  })
})

describe("grid bot", () => {
  it("lays out the grid, then trades the range: buy fills become sells, sell fills become buys and book profit", async () => {
    const w = await world(101)
    await w.store.saveBot({ id: "g1", userId: "u1", signerRef: w.p.delegationId, status: "starting", createdAt: w.clock.t, config: grid() })
    await w.engine.runAll()
    let b = (await w.store.getBot("g1"))!
    expect(b.status).toBe("running")
    expect(w.st.iocs[0].side).toBe("buy") // coin for the sells
    expect(w.st.open.filter((o) => o.side === "buy").map((o) => o.price)).toEqual([90, 95])
    expect(w.st.open.filter((o) => o.side === "sell").map((o) => o.price)).toEqual([105, 110])

    // Price dips to 95: the 95 buy fills and a sell goes up at 100.
    w.moveTo(95); await w.engine.runAll()
    b = (await w.store.getBot("g1"))!
    expect(w.st.open.some((o) => o.side === "sell" && o.price === 100)).toBe(true)
    expect(b.slots).toHaveLength(4)

    // Back up to 100: that sell fills, a buy returns at 95, one round trip earned (one $5 gap).
    w.moveTo(100); await w.engine.runAll()
    b = (await w.store.getBot("g1"))!
    expect(b.roundTrips).toBe(1)
    expect(b.gridProfitUsd).toBeCloseTo(5 * (100 / 95) * (1 - SPOT_FEE_BUFFER), 4)
    expect(w.st.open.some((o) => o.side === "buy" && o.price === 95)).toBe(true)
  })

  it("puts back an order that vanished without filling", async () => {
    const w = await world(101)
    await w.store.saveBot({ id: "g2", userId: "u1", signerRef: w.p.delegationId, status: "starting", createdAt: w.clock.t, config: grid() })
    await w.engine.runAll()
    const gone = w.st.open.find((o) => o.price === 90)!
    w.st.open = w.st.open.filter((o) => o.oid !== gone.oid)
    w.clock.t += 60_000; await w.engine.runAll()
    expect(w.st.open.some((o) => o.price === 90 && o.oid !== gone.oid)).toBe(true)
  })

  it("stopping cancels every order and sells what the grid holds", async () => {
    const w = await world(101)
    await w.store.saveBot({ id: "g3", userId: "u1", signerRef: w.p.delegationId, status: "starting", createdAt: w.clock.t, config: grid() })
    await w.engine.runAll()
    const b = (await w.store.getBot("g3"))!
    await w.store.saveBot({ ...b, status: "stopping", stopReason: "Stopped by you" })
    await w.engine.runAll()
    const done = (await w.store.getBot("g3"))!
    expect(done.status).toBe("stopped")
    expect(w.st.open).toHaveLength(0)
    expect(w.st.cancels).toHaveLength(4)
    expect(w.st.iocs.at(-1)!.side).toBe("sell")
  })

  it("won't start when the price is outside the range", async () => {
    const w = await world(130)
    await w.store.saveBot({ id: "g4", userId: "u1", signerRef: w.p.delegationId, status: "starting", createdAt: w.clock.t, config: grid() })
    await w.engine.runAll()
    const b = (await w.store.getBot("g4"))!
    expect(b.status).toBe("stopped"); expect(b.stopReason).toMatch(/outside the grid range/)
    expect(w.st.open).toHaveLength(0)
  })

  it("perp grids set the leverage and make their sells reduce-only", async () => {
    const w = await world(101)
    await w.store.saveBot({ id: "g5", userId: "u1", signerRef: w.p.delegationId, status: "starting", createdAt: w.clock.t, config: grid({ kind: "perp", symbol: "BTC", leverage: 3, investmentUsd: 200 }) })
    await w.engine.runAll()
    expect(w.st.leverage).toEqual([3])
    expect(w.st.open.filter((o) => o.side === "sell").every((o) => o.reduceOnly)).toBe(true)
    expect(w.st.open.filter((o) => o.side === "buy").every((o) => !o.reduceOnly)).toBe(true)
  })
})
