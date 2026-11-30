import { describe, expect, it } from "vitest"
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts"
import { MemoryStore } from "../src/store.ts"
import { DelegationService, DOMAIN, TYPES, type VenueAttachment } from "../src/delegation.ts"
import { HyperliquidAgentSigners } from "../src/venues/agent-signer.ts"
import { CopyEngine } from "../src/engine.ts"
import { createHandler } from "../src/api.ts"
import type { LeaderEvent } from "../src/types.ts"

const masterKey = Buffer.alloc(32, 9)
const user = privateKeyToAccount(generatePrivateKey())
const stranger = privateKeyToAccount(generatePrivateKey())
const terms = { kinds: ["perp" as const], symbols: ["BTC", "ETH"], maxOrderUsd: 500, maxLeverage: 3, maxDailyNotionalUsd: 800, maxTotalUsd: 5000, windDownHours: 24, expiresInDays: 30 }

function setup() {
  const clock = { t: 1_800_000_000_000 }
  const store = new MemoryStore()
  const approved = new Set<string>()
  const venue: VenueAttachment = { venue: "hyperliquid", verify: async (_d, delegate) => approved.has(delegate.toLowerCase()) }
  const svc = new DelegationService(store, masterKey, [venue], () => clock.t)
  return { clock, store, approved, svc }
}

/** Sign exactly what the API returned, the way a client would: JSON strings -> bigint. */
async function signGrant(account: typeof user, td: any) {
  const m = { ...td.message, maxOrderUsd: BigInt(td.message.maxOrderUsd), maxLeverage: BigInt(td.message.maxLeverage), maxDailyNotionalUsd: BigInt(td.message.maxDailyNotionalUsd), maxTotalUsd: BigInt(td.message.maxTotalUsd), windDownHours: BigInt(td.message.windDownHours), expiresAt: BigInt(td.message.expiresAt) }
  return account.signTypedData({ domain: td.domain, types: td.types, primaryType: "Delegation", message: m })
}
async function live(t = setup()) {
  const p = await t.svc.prepare("u1", { masterAddress: user.address, venue: "hyperliquid", terms })
  t.approved.add(p.delegateAddress.toLowerCase())
  await t.svc.activate("u1", p.delegationId, await signGrant(user, p.typedData))
  return { ...t, p }
}
const intent = (o = {}) => ({ venue: "hyperliquid", kind: "perp" as const, symbol: "BTC", notionalUsd: 100, reduceOnly: false, ...o })

describe("grant creation", () => {
  it("shows the user exactly what they sign, with trade-only scope and no key", async () => {
    const { svc } = setup()
    const p = await svc.prepare("u1", { masterAddress: user.address, venue: "hyperliquid", terms })
    expect(Object.keys(p).sort()).toEqual(["agentName", "delegateAddress", "delegationId", "typedData"])
    expect(p.typedData.message).toMatchObject({ scope: "trade-only", kinds: "perp", symbols: "BTC,ETH", maxOrderUsd: "500", delegator: user.address.toLowerCase() })
    expect(JSON.stringify(p)).not.toMatch(/0x[0-9a-f]{64}\b/)
  })
  it("rejects unbounded or malformed terms", async () => {
    const { svc } = setup()
    const go = (t: object) => svc.prepare("u1", { masterAddress: user.address, venue: "hyperliquid", terms: { ...terms, ...t } })
    await expect(go({ expiresInDays: 365 })).rejects.toThrow("expiresInDays")
    await expect(go({ maxOrderUsd: 0 })).rejects.toThrow("limits")
    await expect(go({ maxLeverage: 100 })).rejects.toThrow("limits")
    await expect(go({ kinds: ["withdraw"] })).rejects.toThrow("kinds")
    await expect(svc.prepare("u1", { masterAddress: "nope", venue: "hyperliquid", terms })).rejects.toThrow("master address")
    await expect(svc.prepare("u1", { masterAddress: user.address, venue: "gmx", terms })).rejects.toThrow("not supported")
  })
})

describe("activation", () => {
  it("needs the delegator's own signature over these exact terms", async () => {
    const t = setup()
    const p = await t.svc.prepare("u1", { masterAddress: user.address, venue: "hyperliquid", terms })
    t.approved.add(p.delegateAddress.toLowerCase())
    await expect(t.svc.activate("u1", p.delegationId, await signGrant(stranger, p.typedData))).rejects.toThrow("signature")
    const tampered = { ...p.typedData, message: { ...p.typedData.message, maxOrderUsd: "5000" } }
    await expect(t.svc.activate("u1", p.delegationId, await signGrant(user, tampered))).rejects.toThrow("signature")
    await expect(t.svc.activate("u2", p.delegationId, await signGrant(user, p.typedData))).rejects.toThrow("not found")
    expect((await t.svc.activate("u1", p.delegationId, await signGrant(user, p.typedData))).status).toBe("active")
  })
  it("stays inactive until the venue itself lists the delegate", async () => {
    const t = setup()
    const p = await t.svc.prepare("u1", { masterAddress: user.address, venue: "hyperliquid", terms })
    await expect(t.svc.activate("u1", p.delegationId, await signGrant(user, p.typedData))).rejects.toThrow("approve the delegate")
    expect(await t.svc.ciphertextFor(p.delegationId)).toBeUndefined()
  })
  it("cannot be activated after the grant expired", async () => {
    const t = setup()
    const p = await t.svc.prepare("u1", { masterAddress: user.address, venue: "hyperliquid", terms })
    t.approved.add(p.delegateAddress.toLowerCase())
    t.clock.t += 31 * 86400_000
    await expect(t.svc.activate("u1", p.delegationId, await signGrant(user, p.typedData))).rejects.toThrow("expired")
  })
})

describe("authorize", () => {
  it("stays inside venue, kind and symbol scope, for opens and closes alike", async () => {
    const { svc, p } = await live()
    for (const [i, why] of [[{ venue: "gmx" }, "venue"], [{ kind: "spot" }, "spot"], [{ symbol: "DOGE" }, "DOGE"], [{ symbol: "DOGE", reduceOnly: true }, "DOGE"]] as const)
      expect(await svc.authorize(p.delegationId, intent(i))).toMatchObject({ ok: false, reason: expect.stringContaining(why) })
    expect((await svc.authorize(p.delegationId, intent())).ok).toBe(true)
  })
  it("caps single orders and the day's total, and releases on failure", async () => {
    const { svc, p } = await live()
    expect(await svc.authorize(p.delegationId, intent({ notionalUsd: 501 }))).toMatchObject({ ok: false, reason: expect.stringContaining("max order") })
    const a = await svc.authorize(p.delegationId, intent({ notionalUsd: 500 }))
    expect(a.ok).toBe(true)
    expect(await svc.authorize(p.delegationId, intent({ notionalUsd: 400 }))).toMatchObject({ ok: false, reason: expect.stringContaining("daily") }) // 900 > 800
    if (a.ok) await a.release()
    expect((await svc.authorize(p.delegationId, intent({ notionalUsd: 400 }))).ok).toBe(true)
  })
  it("resets the daily limit the next UTC day, and lets closes through the caps", async () => {
    const { svc, p, clock } = await live()
    await svc.authorize(p.delegationId, intent({ notionalUsd: 500 }))
    expect((await svc.authorize(p.delegationId, intent({ notionalUsd: 500, reduceOnly: true }))).ok).toBe(true)
    clock.t += 86400_000
    expect((await svc.authorize(p.delegationId, intent({ notionalUsd: 500 }))).ok).toBe(true)
  })
})

describe("revocation and expiry cut off the key", () => {
  it("needs the delegator's signature, then stops everything immediately", async () => {
    const { svc, p } = await live()
    const sign = (a: typeof user) => a.signTypedData({ domain: DOMAIN, types: { Revocation: TYPES.Revocation }, primaryType: "Revocation", message: { delegator: user.address.toLowerCase() as `0x${string}`, delegationId: p.delegationId, action: "revoke" } })
    await expect(svc.revoke("u1", p.delegationId, await sign(stranger))).rejects.toThrow("signature")
    expect(await svc.ciphertextFor(p.delegationId)).toBeDefined()
    await svc.revoke("u1", p.delegationId, await sign(user))
    expect(await svc.ciphertextFor(p.delegationId)).toBeUndefined()
    expect(await svc.authorize(p.delegationId, intent())).toMatchObject({ ok: false, reason: "delegation revoked" })
  })
  it("expiry does the same", async () => {
    const { svc, p, clock } = await live()
    clock.t += 31 * 86400_000
    expect(await svc.ciphertextFor(p.delegationId)).toBeUndefined()
    expect(await svc.authorize(p.delegationId, intent())).toMatchObject({ ok: false, reason: "grant expired" })
  })
})

describe("engine under a real grant", () => {
  const ev = (id: string, o: Partial<LeaderEvent> = {}): LeaderEvent => ({ id, leaderId: "L", venue: "hyperliquid", kind: "perp", symbol: "BTC", side: "buy", size: 1, price: 50000, reduceOnly: false, leaderPositionBefore: 0, leaderEquityUsd: 100000, ts: 0, ...o })
  it("copies inside the grant, and skips what the grant does not cover", async () => {
    const { svc, store, p } = await live()
    const placed: any[] = []
    const signers = new HyperliquidAgentSigners((r, o) => svc.ciphertextFor(r, o), masterKey)
    const engine = new CopyEngine(store, signers, [{ id: "hyperliquid", placeOrder: async (s, o) => { placed.push(o); return { filledSize: o.size, avgPrice: o.limitPrice } } }], svc)
    await store.saveSubscription({ id: "s", userId: "u1", leaderId: "L", status: "active", allocationUsd: 1000, sizing: { type: "fixed", usdPerTrade: 300 }, venues: ["hyperliquid"], kinds: ["perp", "spot"], maxLeverage: 3, maxOrderUsd: 500, maxSlippageBps: 100, signerRef: p.delegationId, createdAt: 0 })
    expect((await engine.handleLeaderEvent(ev("a")))[0].status).toBe("filled")
    expect((await engine.handleLeaderEvent(ev("b")))[0].status).toBe("filled")
    expect((await engine.handleLeaderEvent(ev("c")))[0]).toMatchObject({ status: "skipped", reason: expect.stringContaining("daily") }) // 900 > 800
    expect((await engine.handleLeaderEvent(ev("d", { symbol: "DOGE" })))[0]).toMatchObject({ status: "skipped", reason: expect.stringContaining("DOGE") })
    expect((await engine.handleLeaderEvent(ev("e", { kind: "spot" })))[0]).toMatchObject({ status: "skipped", reason: expect.stringContaining("spot") })
    expect(placed).toHaveLength(2)
  })
})

describe("api", () => {
  it("refuses subscriptions that exceed the signed grant", async () => {
    const { svc, store, p } = await live()
    await store.saveLeader({ id: "L", venue: "hyperliquid", address: "0x" + "1".repeat(40), active: true })
    const handler = createHandler(store, new CopyEngine(store, { get: async () => { throw new Error() } }, [], svc), svc, "tok")
    const call = async (body: object) => {
      let code = 0
      const req: any = { method: "POST", url: "/subscriptions", headers: { authorization: "Bearer tok", "x-user-id": "u1" }, async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify({ leaderId: "L", signerRef: p.delegationId, allocationUsd: 100, kinds: ["perp"], symbols: ["BTC"], maxLeverage: 3, maxOrderUsd: 400, ...body })) } }
      await handler(req, { writeHead: (c: number) => { code = c }, end: () => {} } as any)
      return code
    }
    expect(await call({})).toBe(201)
    expect(await call({ kinds: ["spot"] })).toBe(400)
    expect(await call({ maxLeverage: 10 })).toBe(400)
    expect(await call({ maxOrderUsd: 900 })).toBe(400)
    expect(await call({ symbols: ["DOGE"] })).toBe(400)
    expect(await call({ symbols: undefined })).toBe(400) // grant is symbol-restricted
  })
})

describe("leaders listing", () => {
  it("shows names, never addresses", async () => {
    const { svc, store } = setup()
    await store.saveLeader({ id: "L", venue: "hyperliquid", address: "0x" + "1".repeat(40), displayName: "Ada", active: true })
    await store.saveLeader({ id: "off", venue: "hyperliquid", address: "0x" + "2".repeat(40), active: false })
    const handler = createHandler(store, new CopyEngine(store, { get: async () => { throw new Error() } }, [], svc), svc, "tok")
    let body = ""
    await handler({ method: "GET", url: "/leaders", headers: { authorization: "Bearer tok", "x-user-id": "u1" }, async *[Symbol.asyncIterator]() {} } as any, { writeHead: () => {}, end: (b: string) => { body = b } } as any)
    expect(JSON.parse(body)).toEqual([{ id: "L", displayName: "Ada", venue: "hyperliquid", followers: 0, stats: null }])
    expect(body).not.toContain("0x")
  })
})
