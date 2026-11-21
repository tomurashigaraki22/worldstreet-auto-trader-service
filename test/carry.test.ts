import { describe, expect, it } from "vitest"
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts"
import { MemoryStore } from "../src/store.ts"
import { DelegationService, DOMAIN, TYPES, type VenueAttachment } from "../src/delegation.ts"
import { HyperliquidAgentSigners } from "../src/venues/agent-signer.ts"
import { closeOnly, ForbiddenActionError, tradeOnly } from "../src/signer.ts"
import { CarryEngine, exitReason, scoreMarket, HOURS_PER_YEAR } from "../src/carry.ts"
import { parseCarryBot } from "../src/api.ts"
import type { CarryAccount, CarryMarket, CarryMarketData } from "../src/venues/hyperliquid-carry-data.ts"
import type { CarryVenue, VenueOrder } from "../src/venues/types.ts"
import type { CarryBot, CarryPair } from "../src/types.ts"

const masterKey = Buffer.alloc(32, 7)
const user = privateKeyToAccount(generatePrivateKey())
const terms = { kinds: ["spot" as const, "perp" as const], symbols: ["BTC", "ETH"], maxOrderUsd: 500, maxLeverage: 1, maxDailyNotionalUsd: 5000, maxTotalUsd: 2000, windDownHours: 24, expiresInDays: 30 }
/** Hourly rate for a given APR. */
const hourly = (a: number) => a / HOURS_PER_YEAR
const market = (o: Partial<CarryMarket> = {}): CarryMarket => ({ coin: "BTC", spotToken: "UBTC", perpMid: 100, spotMid: 100, fundingHourly: hourly(0.15), spotVolumeUsd: 50_000_000, ...o })
const steady = (a: number, n = 72) => Array.from({ length: n }, () => hourly(a))

async function signGrant(td: any) {
  const m = td.message
  return user.signTypedData({ domain: td.domain, types: td.types, primaryType: "Delegation", message: { ...m, maxOrderUsd: BigInt(m.maxOrderUsd), maxLeverage: BigInt(m.maxLeverage), maxDailyNotionalUsd: BigInt(m.maxDailyNotionalUsd), maxTotalUsd: BigInt(m.maxTotalUsd), windDownHours: BigInt(m.windDownHours), expiresAt: BigInt(m.expiresAt) } })
}
const signRevoke = (ref: string) => user.signTypedData({ domain: DOMAIN, types: { Revocation: TYPES.Revocation }, primaryType: "Revocation", message: { delegator: user.address.toLowerCase() as `0x${string}`, delegationId: ref, action: "revoke" } })

/** A world: real grant + real key path, fake exchange that keeps balances honest. */
async function world(opts: { apr?: number; failPerp?: boolean; account?: Partial<CarryAccount> } = {}) {
  const clock = { t: 1_800_000_000_000 }
  const store = new MemoryStore()
  const venueAttach: VenueAttachment = { venue: "hyperliquid", verify: async () => true }
  const svc = new DelegationService(store, masterKey, [venueAttach], () => clock.t)
  const p = await svc.prepare("u1", { masterAddress: user.address, venue: "hyperliquid", terms })
  await svc.activate("u1", p.delegationId, await signGrant(p.typedData))

  const state = { apr: opts.apr ?? 0.15, failPerp: opts.failPerp ?? false }
  const account: CarryAccount = { perpFreeUsd: 1000, spotUsdc: 1000, spot: {}, perps: {}, ...opts.account }
  const data: CarryMarketData = {
    markets: async () => [market({ fundingHourly: hourly(state.apr) }), market({ coin: "ETH", spotToken: "UETH", fundingHourly: hourly(state.apr / 2) })],
    fundingHistory: async (coin) => steady(coin === "ETH" ? state.apr / 2 : state.apr),
    account: async () => structuredClone(account),
    fundingEarned: async () => 1.5,
  }
  const placed: Array<VenueOrder & { closeOnlyKey: boolean }> = []
  const leverage: Array<{ coin: string; leverage: number; isCross: boolean }> = []
  const venue: CarryVenue = {
    id: "hyperliquid",
    szDecimals: async () => 5,
    updateLeverage: async (signer, coin, lev, isCross) => {
      await signer.signTrade({ type: "updateLeverage", asset: 0, isCross, leverage: lev }, 1)
      leverage.push({ coin, leverage: lev, isCross })
    },
    placeOrder: async (signer, o) => {
      // The same shape the real adapter signs, so the signer locks see real payloads.
      await signer.signTrade({ type: "order", orders: [{ a: o.kind === "spot" ? 10_001 : 0, b: o.side === "buy", r: o.kind === "perp" && o.reduceOnly }] }, 1)
      if (o.kind === "perp" && !o.reduceOnly && state.failPerp) throw new Error("Order not filled (IOC expired)")
      placed.push({ ...o, closeOnlyKey: false })
      const coin = o.kind === "spot" ? (o.symbol === "UBTC" ? "BTC" : "ETH") : o.symbol
      if (o.kind === "spot") {
        account.spot[o.symbol] = (account.spot[o.symbol] ?? 0) + (o.side === "buy" ? o.size : -o.size)
        account.spotUsdc += (o.side === "buy" ? -1 : 1) * o.size * 100
      } else {
        const now = account.perps[coin]?.size ?? 0
        const size = now + (o.side === "buy" ? o.size : -o.size)
        if (Math.abs(size) < 1e-9) delete account.perps[coin]
        else account.perps[coin] = { size, liquidationPx: 190 }
      }
      return { filledSize: o.size, avgPrice: 100 }
    },
  }
  const signers = new HyperliquidAgentSigners((r, o) => svc.ciphertextFor(r, o), masterKey)
  const engine = new CarryEngine(store, svc, signers, venue, data, () => clock.t)
  const bot: CarryBot = { id: "b1", userId: "u1", signerRef: p.delegationId, status: "running", allocationUsd: 1000, coins: ["BTC", "ETH"], config: { minEntryApr: 0.1, exitApr: 0, maxBasisBps: 25, maxSlippageBps: 30, maxPairUsd: 200 }, pairs: [], createdAt: clock.t }
  await store.saveCarryBot(bot)
  return { clock, store, svc, p, state, account, placed, leverage, engine }
}

describe("market scoring", () => {
  const cfg = { minEntryApr: 0.1, maxBasisBps: 25 }
  it("enters only on steady, high, currently-positive funding with prices close together", () => {
    expect(scoreMarket(market(), steady(0.15), cfg)).toMatchObject({ eligible: true })
    expect(scoreMarket(market(), steady(0.05), cfg)).toMatchObject({ eligible: false, reason: "funding too low" })
    expect(scoreMarket(market(), steady(0.15, 20), cfg)).toMatchObject({ eligible: false, reason: "not enough funding history" })
    const choppy = Array.from({ length: 72 }, (_, i) => hourly(i % 2 ? 0.6 : -0.1))
    expect(scoreMarket(market(), choppy, cfg)).toMatchObject({ eligible: false, reason: "funding not steady" })
    expect(scoreMarket(market({ fundingHourly: -0.00001 }), steady(0.15), cfg)).toMatchObject({ eligible: false, reason: "funding negative right now" })
    expect(scoreMarket(market({ perpMid: 101 }), steady(0.15), cfg)).toMatchObject({ eligible: false, reason: "spot and perp prices too far apart" })
    expect(scoreMarket(market({ spotVolumeUsd: 400_000 }), steady(0.15), cfg)).toMatchObject({ eligible: false, reason: "spot market too thin" })
  })
})

describe("exit rules", () => {
  const pair: CarryPair = { coin: "BTC", spotToken: "UBTC", spotSize: 1, perpSize: 1, spotEntryUsd: 100, perpEntryUsd: 100, openedAt: 0 }
  const acct = (perps: CarryAccount["perps"]): CarryAccount => ({ perpFreeUsd: 0, spotUsdc: 0, spot: {}, perps })
  it("keeps a healthy pair and leaves on lost hedge, liquidation risk or negative funding", () => {
    expect(exitReason(pair, market(), steady(0.1, 8), acct({ BTC: { size: -1, liquidationPx: 190 } }), { exitApr: 0 })).toBeUndefined()
    expect(exitReason(pair, market(), steady(0.1, 8), acct({}), { exitApr: 0 })).toBe("hedge lost")
    expect(exitReason(pair, market(), steady(0.1, 8), acct({ BTC: { size: -1, liquidationPx: 120 } }), { exitApr: 0 })).toBe("short near liquidation")
    expect(exitReason(pair, market(), steady(-0.05, 8), acct({ BTC: { size: -1, liquidationPx: 190 } }), { exitApr: 0 })).toBe("funding turned")
  })
})

describe("close-only signer", () => {
  const inner = tradeOnly({ address: "0x1", signAction: async () => "sig" })
  const s = closeOnly(inner)
  const order = (o: object) => ({ type: "order", orders: [o] })
  it("signs only orders that shrink a position", async () => {
    await expect(s.signTrade(order({ a: 0, b: true, r: true }), 1)).resolves.toBe("sig")
    await expect(s.signTrade(order({ a: 10_001, b: false, r: false }), 1)).resolves.toBe("sig")
    await expect(s.signTrade({ type: "cancel", cancels: [] }, 1)).resolves.toBe("sig")
    await expect(s.signTrade(order({ a: 0, b: false, r: false }), 1)).rejects.toBeInstanceOf(ForbiddenActionError)
    await expect(s.signTrade(order({ a: 10_001, b: true, r: false }), 1)).rejects.toBeInstanceOf(ForbiddenActionError)
    await expect(s.signTrade({ type: "updateLeverage", asset: 0, leverage: 20 }, 1)).rejects.toBeInstanceOf(ForbiddenActionError)
    await expect(s.signTrade({ type: "withdraw3" }, 1)).rejects.toBeInstanceOf(ForbiddenActionError)
  })
})

describe("grant total limit and wind-down", () => {
  const intent = (o = {}) => ({ venue: "hyperliquid", kind: "perp" as const, symbol: "BTC", notionalUsd: 400, reduceOnly: false, ...o })
  it("caps what is open at once; closes free room again", async () => {
    const { svc, p } = await world()
    for (let i = 0; i < 5; i++) expect((await svc.authorize(p.delegationId, intent())).ok).toBe(true) // 2000
    expect(await svc.authorize(p.delegationId, intent({ notionalUsd: 50 }))).toMatchObject({ ok: false, reason: "grant total limit reached" })
    expect((await svc.authorize(p.delegationId, intent({ reduceOnly: true }))).ok).toBe(true)
    expect((await svc.authorize(p.delegationId, intent({ notionalUsd: 50 }))).ok).toBe(true)
  })
  it("checks spot legs against the perp coin the user signed", async () => {
    const { svc, p } = await world()
    expect((await svc.authorize(p.delegationId, intent({ kind: "spot", symbol: "UBTC" }))).ok).toBe(true)
    expect(await svc.authorize(p.delegationId, intent({ kind: "spot", symbol: "USOL" }))).toMatchObject({ ok: false })
  })
  it("after revoke: no opens, closes only, and only for the signed window", async () => {
    const { svc, p, clock } = await world()
    await svc.revoke("u1", p.delegationId, await signRevoke(p.delegationId))
    expect(await svc.authorize(p.delegationId, intent())).toMatchObject({ ok: false, reason: "delegation revoked" })
    expect((await svc.authorize(p.delegationId, intent({ reduceOnly: true }))).ok).toBe(true)
    expect(await svc.ciphertextFor(p.delegationId)).toBeUndefined()
    expect(await svc.ciphertextFor(p.delegationId, { closeOnly: true })).toBeDefined()
    clock.t += 25 * 3600_000
    expect(await svc.authorize(p.delegationId, intent({ reduceOnly: true }))).toMatchObject({ ok: false })
    expect(await svc.ciphertextFor(p.delegationId, { closeOnly: true })).toBeUndefined()
  })
})

describe("carry engine", () => {
  it("opens the best-paying pair: 1x isolated, spot first, short what arrived", async () => {
    const w = await world()
    const bot = await w.engine.run("b1")
    expect(w.leverage).toEqual([{ coin: "BTC", leverage: 1, isCross: false }])
    expect(w.placed.map((o) => `${o.kind}:${o.side}`)).toEqual(["spot:buy", "perp:sell"])
    expect(w.placed[0].size).toBeCloseTo(2) // $200 at $100
    expect(w.placed[1].size).toBeCloseTo(1.998, 3) // spot after fee buffer
    expect(bot!.pairs).toHaveLength(1)
    expect(bot!.pairs[0]).toMatchObject({ coin: "BTC", spotToken: "UBTC" })
  })
  it("adds one pair per pass, up to the allocation", async () => {
    const w = await world()
    await w.engine.run("b1")
    const second = await w.engine.run("b1")
    expect(second!.pairs.map((p) => p.coin)).toEqual(["BTC"]) // ETH pays 7.5%: below the 10% entry
    expect(second!.lastNote).toBe("No market pays enough right now")
  })
  it("closes when funding turns: short first, then spot", async () => {
    const w = await world()
    await w.engine.run("b1")
    w.state.apr = -0.05
    w.placed.length = 0
    const bot = await w.engine.run("b1")
    expect(w.placed.map((o) => `${o.kind}:${o.side}:${o.reduceOnly}`)).toEqual(["perp:buy:true", "spot:sell:true"])
    expect(bot!.pairs).toEqual([])
    const orders = await w.store.listCarryOrders("b1")
    expect(orders.find((o) => o.action === "close")?.reason).toBe("funding turned")
  })
  it("never leaves spot unhedged: a failed short sells the spot back", async () => {
    const w = await world({ failPerp: true })
    const bot = await w.engine.run("b1")
    expect(w.placed.map((o) => `${o.kind}:${o.side}`)).toEqual(["spot:buy", "spot:sell"])
    expect(bot!.pairs).toEqual([])
  })
  it("waits, without trading, when the user hasn't moved USDC to spot", async () => {
    const w = await world({ account: { spotUsdc: 0 } })
    const bot = await w.engine.run("b1")
    expect(w.placed).toEqual([])
    expect(bot!.lastNote).toBe("Waiting for USDC in your spot balance")
  })
  it("stops on request: closes everything, then stops", async () => {
    const w = await world()
    await w.engine.run("b1")
    const b = (await w.store.getCarryBot("b1"))!
    await w.store.saveCarryBot({ ...b, status: "stopping", stopReason: "Stopped by you" })
    const bot = await w.engine.run("b1")
    expect(bot).toMatchObject({ status: "stopped", pairs: [] })
  })
  it("on revoke, winds down with the close-only key and opens nothing", async () => {
    const w = await world()
    await w.engine.run("b1")
    await w.svc.revoke("u1", w.p.delegationId, await signRevoke(w.p.delegationId))
    w.placed.length = 0
    const bot = await w.engine.run("b1")
    expect(w.placed.every((o) => o.reduceOnly && (o.kind === "perp" ? o.side === "buy" : o.side === "sell"))).toBe(true)
    expect(bot).toMatchObject({ status: "stopped", stopReason: "Permission revoked", pairs: [] })
  })
  it("after the wind-down window, touches nothing and tells the user", async () => {
    const w = await world()
    await w.engine.run("b1")
    await w.svc.revoke("u1", w.p.delegationId, await signRevoke(w.p.delegationId))
    w.clock.t += 25 * 3600_000
    w.placed.length = 0
    const bot = await w.engine.run("b1")
    expect(w.placed).toEqual([])
    expect(bot).toMatchObject({ status: "stopped", lastNote: expect.stringContaining("Close them from your account") })
  })
})

describe("carry bot setup", () => {
  it("must fit inside the signed grant", async () => {
    const { store, p } = await world()
    const signer = await store.getSigner(p.delegationId)
    expect(parseCarryBot({ allocationUsd: 1000 }, signer, "u1")).toMatchObject({ coins: ["BTC", "ETH"], config: { maxPairUsd: 500 } })
    expect(parseCarryBot({ allocationUsd: 3000 }, signer, "u1")).toBe("allocationUsd exceeds the signed total limit")
    expect(parseCarryBot({ allocationUsd: 1000, coins: ["SOL"] }, signer, "u1")).toMatch(/coins must be among/)
    expect(parseCarryBot({ allocationUsd: 1000, config: { maxPairUsd: 900 } }, signer, "u1")).toMatch(/maxPairUsd/)
    expect(parseCarryBot({ allocationUsd: 1000 }, signer, "someone-else")).toMatch(/not an active delegation/)
    expect(parseCarryBot({ allocationUsd: 1000 }, { ...signer!, grant: { ...signer!.grant, kinds: ["perp"] } }, "u1")).toMatch(/both spot and perp/)
  })
})

describe("Hyperliquid carry data", () => {
  it("matches spot prices by pair name, not list position", async () => {
    const { HyperliquidCarryData } = await import("../src/venues/hyperliquid-carry-data.ts")
    const replies: Record<string, unknown> = {
      metaAndAssetCtxs: [{ universe: [{ name: "BTC", szDecimals: 5 }, { name: "DOGE", szDecimals: 0 }] }, [{ funding: "0.0000125", midPx: "60100" }, { funding: "0", midPx: "0.1" }]],
      spotMetaAndAssetCtxs: [
        { tokens: [{ index: 0, name: "USDC" }, { index: 1, name: "JUNK" }, { index: 2, name: "UBTC" }], universe: [{ name: "@1", index: 1, tokens: [1, 0] }, { name: "@2", index: 2, tokens: [2, 0] }] },
        [{ coin: "@2", midPx: "60000", dayNtlVlm: "176000000" }, { coin: "@1", midPx: "0.00004" }],
      ],
    }
    const fetch = (async (_u: string, init: any) => ({ ok: true, json: async () => replies[JSON.parse(init.body).type] })) as unknown as typeof globalThis.fetch
    const [btc, ...rest] = await new HyperliquidCarryData({ fetch }).markets()
    expect(btc).toMatchObject({ coin: "BTC", spotToken: "UBTC", perpMid: 60100, spotMid: 60000, fundingHourly: 0.0000125, spotVolumeUsd: 176000000 })
    expect(rest).toEqual([])
  })
})

describe("venue approval relay", () => {
  it("forwards only an approval of this delegation's key, under its expiring name", async () => {
    const { HyperliquidAttachment } = await import("../src/venues/hyperliquid-attach.ts")
    const sent: any[] = []
    const fetch = (async (_u: string, init: any) => { sent.push(JSON.parse(init.body)); return { ok: true, json: async () => ({ status: "ok" }) } }) as unknown as typeof globalThis.fetch
    const clock = { t: 1_800_000_000_000 }
    const store = new MemoryStore()
    const svc = new DelegationService(store, masterKey, [new HyperliquidAttachment({ fetch })], () => clock.t)
    const p = await svc.prepare("u1", { masterAddress: user.address, venue: "hyperliquid", terms })
    expect(p.agentName).toBe(`vivid valid_until ${(Number(p.typedData.message.expiresAt) + 24 * 3600) * 1000}`)
    const signed = (o: object = {}) => ({ action: { type: "approveAgent", signatureChainId: "0xa4b1", hyperliquidChain: "Mainnet", agentAddress: p.delegateAddress, agentName: p.agentName, nonce: 5, ...o }, nonce: 5, signature: { r: "0x1", s: "0x2", v: 27 } })
    await expect(svc.submitVenueApproval("u1", p.delegationId, signed({ agentAddress: "0x" + "9".repeat(40) }))).rejects.toThrow("different key")
    await expect(svc.submitVenueApproval("u1", p.delegationId, signed({ agentName: "vivid" }))).rejects.toThrow("wrong name")
    await expect(svc.submitVenueApproval("u1", p.delegationId, signed({ hyperliquidChain: "Testnet" }))).rejects.toThrow("mainnet")
    await expect(svc.submitVenueApproval("u2", p.delegationId, signed())).rejects.toThrow("not found")
    expect(sent).toHaveLength(0)
    await svc.submitVenueApproval("u1", p.delegationId, signed())
    expect(sent[0].action.agentAddress).toBe(p.delegateAddress)
  })
})
