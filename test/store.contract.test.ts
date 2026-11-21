import { afterAll, describe, expect, it } from "vitest"
import { MemoryStore, type Store } from "../src/store.ts"
import { MongoStore } from "../src/mongo-store.ts"

const subject = (id = "s1") => ({ id, userId: "u1", leaderId: "L", status: "active" as const, allocationUsd: 100, sizing: { type: "proportional" as const }, venues: ["hyperliquid"], kinds: ["perp" as const], maxLeverage: 2, maxOrderUsd: 100, maxSlippageBps: 50, signerRef: "r", createdAt: 1 })

function contract(name: string, make: () => Promise<Store>) {
  describe(`${name} store`, () => {
    it("round-trips subscriptions and filters by leader/status", async () => {
      const s = await make()
      await s.saveSubscription(subject("a")); await s.saveSubscription({ ...subject("b"), status: "paused" })
      expect((await s.activeForLeader("L")).map((x) => x.id)).toEqual(["a"])
      expect(await s.listSubscriptions("u1")).toHaveLength(2)
      expect(await s.getSubscription("zzz")).toBeUndefined()
    })
    it("tracks positions per subscription", async () => {
      const s = await make()
      await s.savePosition("a", { venue: "hl", kind: "perp", symbol: "BTC", size: 1, notionalUsd: 5 })
      await s.savePosition("a", { venue: "hl", kind: "perp", symbol: "BTC", size: 2, notionalUsd: 9 })
      expect(await s.positionsFor("a")).toEqual([{ venue: "hl", kind: "perp", symbol: "BTC", size: 2, notionalUsd: 9 }])
      expect(await s.getPosition("a", "hl", "perp", "ETH")).toBeUndefined()
      expect(await s.positionsFor("b")).toEqual([])
    })
    it("claims a key exactly once, even concurrently", async () => {
      const s = await make()
      const r = await Promise.all([s.claim("k"), s.claim("k"), s.claim("k")])
      expect(r.filter(Boolean)).toHaveLength(1)
    })
    it("keeps leader cursor across upserts and signers by ref", async () => {
      const s = await make()
      await s.saveLeader({ id: "L", venue: "hyperliquid", address: "0x1", active: true })
      await s.setLeaderCursor("L", 42)
      await s.saveLeader({ id: "L", venue: "hyperliquid", address: "0x2", active: true })
      expect(await s.getLeader("L")).toMatchObject({ address: "0x2", cursor: 42 })
      expect(await s.activeLeaders()).toHaveLength(1)
      await s.saveSigner({ ref: "r", userId: "u", venue: "hyperliquid", masterAddress: "0x", agentAddress: "0x", ciphertext: "c", status: "pending", grant: { kinds: ["perp"], symbols: [], maxOrderUsd: 1, maxLeverage: 1, maxDailyNotionalUsd: 1, maxTotalUsd: 1, windDownHours: 0, expiresAt: 1 }, createdAt: 1 })
      expect((await s.getSigner("r"))?.status).toBe("pending")
    })
    it("accumulates daily notional atomically and lists signers by user", async () => {
      const s = await make()
      const t = await Promise.all([s.addDailyNotional("r", "d", 10), s.addDailyNotional("r", "d", 5), s.addDailyNotional("r", "d", -3)])
      expect(await s.addDailyNotional("r", "d", 0)).toBe(12)
      expect(Math.max(...t)).toBeGreaterThanOrEqual(12 - 5)
      expect(await s.addDailyNotional("r", "other-day", 1)).toBe(1)
      await s.saveSigner({ ref: "r", userId: "u", venue: "hyperliquid", masterAddress: "0x", agentAddress: "0x", ciphertext: "c", status: "pending", grant: { kinds: ["perp"], symbols: [], maxOrderUsd: 1, maxLeverage: 1, maxDailyNotionalUsd: 1, maxTotalUsd: 1, windDownHours: 0, expiresAt: 1 }, createdAt: 1 })
      expect(await s.listSigners("u")).toHaveLength(1)
      expect(await s.listSigners("x")).toHaveLength(0)
    })
    it("lists a user's orders", async () => {
      const s = await make()
      await s.saveOrder({ id: "o1", subscriptionId: "a", userId: "u1", eventId: "e", status: "filled", venue: "hl", kind: "perp", symbol: "BTC", side: "buy", size: 1, price: 1, ts: 1 })
      expect(await s.listOrders("u1")).toHaveLength(1)
      expect(await s.listOrders("u2")).toHaveLength(0)
    })
  })
}

contract("memory", async () => new MemoryStore())
if (process.env.MONGO_URL) {
  const stores: MongoStore[] = []
  contract("mongo", async () => { const s = await MongoStore.connect(process.env.MONGO_URL!, `ct_${Math.random().toString(36).slice(2)}`); stores.push(s); return s })
  afterAll(async () => { for (const s of stores) await s.close() })
} else it.skip("mongo store (set MONGO_URL to run)", () => {})
