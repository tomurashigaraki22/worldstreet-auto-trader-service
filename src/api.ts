import { randomUUID, timingSafeEqual } from "node:crypto"
import type { IncomingMessage, ServerResponse } from "node:http"
import type { CopyEngine } from "./engine.ts"
import type { Store } from "./store.ts"
import type { DelegationService } from "./delegation.ts"
import type { CarryBot, CarryConfig, LeaderEvent, MarketKind, SignerRecord, Subscription } from "./types.ts"
import { DEFAULT_CONFIG, MIN_LEG_USD, type CarryEngine, type MarketScore } from "./carry.ts"
import { SPOT_FOR_PERP } from "./markets.ts"
import { parseBot, type BotEngine } from "./bots.ts"
import type { HyperliquidLeaderStats } from "./leader-stats.ts"
import type { TradingBot } from "./types.ts"
import { copyPnl } from "./copy-pnl.ts"

const KINDS: MarketKind[] = ["spot", "perp"]
const num = (v: unknown, min: number, max = Infinity) => typeof v === "number" && Number.isFinite(v) && v >= min && v <= max

/** Validate follower-controlled settings; returns an error string or the clean subscription fields. */
export function parseSubscription(b: any): string | Omit<Subscription, "id" | "userId" | "status" | "createdAt"> {
  if (typeof b?.leaderId !== "string" || !b.leaderId) return "leaderId required"
  if (typeof b.signerRef !== "string" || !b.signerRef) return "signerRef required"
  if (!num(b.allocationUsd, 10)) return "allocationUsd must be >= 10"
  const sizing = b.sizing?.type === "fixed" ? (num(b.sizing.usdPerTrade, 10) ? { type: "fixed" as const, usdPerTrade: b.sizing.usdPerTrade } : null) : { type: "proportional" as const }
  if (!sizing) return "fixed sizing needs usdPerTrade >= 10"
  const kinds = Array.isArray(b.kinds) && b.kinds.length ? b.kinds : KINDS
  if (!kinds.every((k: unknown) => KINDS.includes(k as MarketKind))) return "kinds must be spot and/or perp"
  const venues = Array.isArray(b.venues) && b.venues.length ? b.venues : ["hyperliquid"]
  if (!venues.every((v: unknown) => typeof v === "string")) return "venues must be strings"
  const maxLeverage = b.maxLeverage ?? 3, maxOrderUsd = b.maxOrderUsd ?? b.allocationUsd, maxSlippageBps = b.maxSlippageBps ?? 100
  if (!num(maxLeverage, 1, 50) || !num(maxOrderUsd, 10) || !num(maxSlippageBps, 1, 1000)) return "invalid risk limits"
  const symbols = Array.isArray(b.symbols) ? b.symbols.filter((s: unknown) => typeof s === "string") : undefined
  return { leaderId: b.leaderId, signerRef: b.signerRef, allocationUsd: b.allocationUsd, sizing, kinds, venues, symbols, maxLeverage, maxOrderUsd, maxSlippageBps }
}

export function parseLeaderEvent(b: any): string | LeaderEvent {
  const ok = typeof b?.id === "string" && typeof b.leaderId === "string" && typeof b.venue === "string" && typeof b.symbol === "string" &&
    KINDS.includes(b.kind) && (b.side === "buy" || b.side === "sell") && num(b.size, 1e-12) && num(b.price, 1e-12) &&
    typeof b.reduceOnly === "boolean" && typeof b.leaderPositionBefore === "number" && num(b.leaderEquityUsd, 0)
  return ok ? { ...b, ts: b.ts ?? Date.now() } : "invalid leader event"
}

/**
 * Validate a carry bot against the signed grant it will run under. Returns an
 * error string or the clean fields. Every limit here can only be tighter than
 * what the user signed.
 */
export function parseCarryBot(b: any, signer: SignerRecord | undefined, userId: string): string | Pick<CarryBot, "signerRef" | "allocationUsd" | "coins" | "config"> {
  if (!signer || signer.userId !== userId || signer.status !== "active") return "signerRef is not an active delegation of yours"
  const g = signer.grant
  if (!g.kinds.includes("spot") || !g.kinds.includes("perp")) return "the delegation must cover both spot and perp"
  if (!num(b?.allocationUsd, MIN_LEG_USD * 4)) return `allocationUsd must be at least ${MIN_LEG_USD * 4}`
  if (b.allocationUsd > g.maxTotalUsd) return "allocationUsd exceeds the signed total limit"
  const supported = Object.keys(SPOT_FOR_PERP).filter((c) => !g.symbols.length || g.symbols.includes(c))
  const coins: string[] = Array.isArray(b.coins) && b.coins.length ? [...new Set<string>(b.coins)] : supported
  if (!coins.length) return "the delegation covers no carry markets"
  if (!coins.every((c) => supported.includes(c))) return `coins must be among ${supported.join(", ")}`
  const c = { ...DEFAULT_CONFIG, maxPairUsd: Math.min(g.maxOrderUsd, Math.floor(b.allocationUsd / 2)), ...(b.config ?? {}) } as CarryConfig
  if (!num(c.minEntryApr, 0.03, 1)) return "minEntryApr must be 0.03-1"
  if (!num(c.exitApr, -0.5, c.minEntryApr)) return "exitApr must be between -0.5 and minEntryApr"
  if (!num(c.maxBasisBps, 5, 100)) return "maxBasisBps must be 5-100"
  if (!num(c.maxSlippageBps, 5, 100)) return "maxSlippageBps must be 5-100"
  if (!num(c.maxPairUsd, MIN_LEG_USD, g.maxOrderUsd)) return "maxPairUsd must fit the signed max order"
  const config: CarryConfig = { minEntryApr: c.minEntryApr, exitApr: c.exitApr, maxBasisBps: c.maxBasisBps, maxSlippageBps: c.maxSlippageBps, maxPairUsd: c.maxPairUsd }
  return { signerRef: signer.ref, allocationUsd: b.allocationUsd, coins, config }
}

function safeEqual(a: string, b: string) {
  const x = Buffer.from(a), y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}

async function readJson(req: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const c of req) { size += c.length; if (size > 64_000) throw new Error("body too large"); chunks.push(c) }
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {}
}

export function createHandler(store: Store, engine: CopyEngine, delegations: DelegationService, serviceToken: string, carry?: CarryEngine, bots?: BotEngine, stats?: HyperliquidLeaderStats, marks?: () => Promise<Record<string, number>>) {
  let scanCache: { at: number; scores: MarketScore[] } | undefined
  return async (req: IncomingMessage, res: ServerResponse) => {
    const send = (code: number, body: unknown) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(body)) }
    try {
      const auth = (req.headers.authorization ?? "").replace(/^Bearer /, "")
      if (!safeEqual(auth, serviceToken)) return send(401, { error: "unauthorized" })
      const userId = String(req.headers["x-user-id"] ?? "")
      const url = new URL(req.url ?? "/", "http://x")
      const route = `${req.method} ${url.pathname}`

      if (route === "POST /internal/leader-events") {
        const e = parseLeaderEvent(await readJson(req))
        if (typeof e === "string") return send(400, { error: e })
        return send(202, { orders: await engine.handleLeaderEvent(e) })
      }
      if (route === "POST /internal/leaders") {
        const b = await readJson(req)
        if (typeof b.id !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(b.address ?? "")) return send(400, { error: "id and address required" })
        await store.saveLeader({ id: b.id, venue: "hyperliquid", address: b.address.toLowerCase(), displayName: typeof b.displayName === "string" ? b.displayName.slice(0, 40) : undefined, active: b.active !== false })
        return send(200, await store.getLeader(b.id))
      }
      if (!userId) return send(400, { error: "x-user-id required" })

      if (route === "POST /subscriptions") {
        const p = parseSubscription(await readJson(req))
        if (typeof p === "string") return send(400, { error: p })
        const leader = await store.getLeader(p.leaderId)
        if (!leader?.active) return send(400, { error: "unknown leader" })
        const signer = await store.getSigner(p.signerRef)
        if (!signer || signer.userId !== userId || signer.status !== "active") return send(400, { error: "signerRef is not an active signer of yours" })
        if (p.venues.length !== 1 || p.venues[0] !== signer.venue) return send(400, { error: "delegation does not cover those venues" })
        const g = signer.grant
        if (!p.kinds.every((k) => g.kinds.includes(k))) return send(400, { error: "kinds exceed the signed grant" })
        if (g.symbols.length && (!p.symbols?.length || !p.symbols.every((x) => g.symbols.includes(x)))) return send(400, { error: "symbols must be within the signed grant" })
        if (p.maxLeverage > g.maxLeverage || p.maxOrderUsd > g.maxOrderUsd) return send(400, { error: "limits exceed the signed grant" })
        const sub: Subscription = { ...p, id: randomUUID(), userId, status: "active", createdAt: Date.now() }
        await store.saveSubscription(sub)
        return send(201, sub)
      }
      if (route === "POST /delegations") {
        const b = await readJson(req)
        try {
          return send(201, await delegations.prepare(userId, { masterAddress: b.masterAddress, venue: b.venue ?? "hyperliquid", terms: {
            kinds: b.kinds ?? ["spot", "perp"], symbols: b.symbols ?? [], maxOrderUsd: b.maxOrderUsd, maxLeverage: b.maxLeverage ?? 3,
            maxDailyNotionalUsd: b.maxDailyNotionalUsd, maxTotalUsd: b.maxTotalUsd ?? b.maxDailyNotionalUsd, windDownHours: b.windDownHours ?? 24,
            expiresInDays: b.expiresInDays ?? 30 } }))
        } catch (e) { return send(400, { error: (e as Error).message }) }
      }
      if (route === "GET /delegations") return send(200, (await store.listSigners(userId)).map(({ ciphertext, ...pub }) => pub))
      const va = url.pathname.match(/^\/delegations\/([\w-]+)\/(venue-approval|revocation)$/)
      if (va) {
        try {
          if (va[2] === "revocation" && req.method === "GET") return send(200, { typedData: await delegations.revocationFor(userId, va[1]) })
          if (va[2] === "venue-approval" && req.method === "POST") { await delegations.submitVenueApproval(userId, va[1], await readJson(req)); return send(200, { ok: true }) }
        } catch (e) { return send(409, { error: (e as Error).message }) }
      }
      const dg = url.pathname.match(/^\/delegations\/([\w-]+)\/(activate|revoke)$/)
      if (dg && req.method === "POST") {
        const { signature } = await readJson(req)
        if (typeof signature !== "string" || !/^0x[0-9a-fA-F]+$/.test(signature)) return send(400, { error: "signature required" })
        try {
          if (dg[2] === "revoke") { await delegations.revoke(userId, dg[1], signature as `0x${string}`); return send(200, { ok: true }) }
          const r = await delegations.activate(userId, dg[1], signature as `0x${string}`)
          return send(200, { delegationId: r.ref, status: r.status, delegateAddress: r.agentAddress, grant: r.grant })
        } catch (e) { return send(409, { error: (e as Error).message }) }
      }
      if (carry && route === "GET /carry/markets") {
        if (!scanCache || Date.now() - scanCache.at > 60_000) scanCache = { at: Date.now(), scores: await carry.scan() }
        return send(200, scanCache.scores)
      }
      if (carry && route === "POST /carry-bots") {
        const b = await readJson(req)
        const signer = typeof b.signerRef === "string" ? await store.getSigner(b.signerRef) : undefined
        const p = parseCarryBot(b, signer, userId)
        if (typeof p === "string") return send(400, { error: p })
        // One bot per delegation: the grant's limits are shared, so two bots would split them unpredictably.
        if ((await store.listCarryBots(userId)).some((x) => x.signerRef === p.signerRef && x.status !== "stopped")) return send(409, { error: "a bot is already running on this delegation" })
        const bot: CarryBot = { ...p, id: randomUUID(), userId, status: "running", pairs: [], createdAt: Date.now() }
        await store.saveCarryBot(bot)
        return send(201, bot)
      }
      if (carry && route === "GET /carry-bots") return send(200, await store.listCarryBots(userId))
      const cb = url.pathname.match(/^\/carry-bots\/([\w-]+)(\/stop)?$/)
      if (carry && cb) {
        const bot = await store.getCarryBot(cb[1])
        if (!bot || bot.userId !== userId) return send(404, { error: "not found" })
        if (!cb[2] && req.method === "GET") {
          const earnedUsd = await carry.earnings(bot).catch(() => undefined)
          return send(200, { ...bot, earnedUsd, orders: (await store.listCarryOrders(bot.id)).slice(0, 100) })
        }
        if (cb[2] && req.method === "POST") {
          // Stopping only closes positions, so it needs no signature; revoking the delegation does.
          if (bot.status !== "running") return send(200, bot)
          const next: CarryBot = { ...bot, status: bot.pairs.length ? "stopping" : "stopped", stopReason: "Stopped by you" }
          await store.saveCarryBot(next)
          return send(200, next)
        }
      }
      if (route === "GET /leaders") {
        const [leaders, followers] = await Promise.all([store.activeLeaders(), store.followerCounts()])
        const rows = await Promise.all(leaders.map(async (l) => {
          const s = stats ? await stats.get(l.address).catch(() => undefined) : undefined
          const { positions, recent, ...summary } = s ?? ({} as any)
          // Never the address: the board shows track records, not where to front-run the leader.
          return { id: l.id, displayName: l.displayName ?? l.id, venue: l.venue, followers: followers[l.id] ?? 0, stats: s ? { ...summary, openPositions: positions.length } : null }
        }))
        return send(200, rows)
      }
      // Look up any trader by address: is it a real account, and what is its track record?
      // Copying an address that isn't on the board isn't open yet (copyable: false).
      const lk = url.pathname.match(/^\/lookup\/(0x[0-9a-fA-F]{40})$/)
      if (lk && req.method === "GET") {
        if (!stats) return send(503, { error: "lookups unavailable" })
        const address = lk[1].toLowerCase()
        const s = await stats.get(address).catch(() => undefined)
        if (!s) return send(502, { error: "could not read that account right now" })
        const empty = s.equityUsd <= 0 && s.trades30d === 0 && s.pnlAllTime === 0 && !s.positions.length
        if (empty) return send(404, { error: "no trading history on that address" })
        const leader = (await store.activeLeaders()).find((l) => l.address === address)
        return send(200, { address, stats: s, leaderId: leader?.id ?? null, copyable: !!leader })
      }
      const ld = url.pathname.match(/^\/leaders\/([\w-]+)$/)
      if (ld && req.method === "GET") {
        const l = await store.getLeader(ld[1])
        if (!l?.active) return send(404, { error: "not found" })
        const followers = (await store.followerCounts())[l.id] ?? 0
        const s = stats ? await stats.get(l.address).catch(() => undefined) : undefined
        return send(200, { id: l.id, displayName: l.displayName ?? l.id, venue: l.venue, followers, stats: s ?? null })
      }

      if (bots && route === "POST /bots") {
        const b = await readJson(req)
        const signer = typeof b.signerRef === "string" ? await store.getSigner(b.signerRef) : undefined
        const p = parseBot(b, signer, userId)
        if (typeof p === "string") return send(400, { error: p })
        // One bot per delegation: the signed limits are shared, so two bots would split them unpredictably.
        if ((await store.listBots(userId)).some((x) => x.signerRef === p.signerRef && x.status !== "stopped")) return send(409, { error: "a bot is already running on this permission" })
        const bot: TradingBot = { ...p, id: randomUUID(), userId, status: "starting", createdAt: Date.now() }
        await store.saveBot(bot)
        // Start straight away rather than waiting for the next loop.
        const started = await bots.runOne(bot).catch(() => bot)
        return send(201, started)
      }
      if (bots && route === "GET /bots") return send(200, await store.listBots(userId))
      const bt = url.pathname.match(/^\/bots\/([\w-]+)(\/stop)?$/)
      if (bots && bt) {
        const bot = await store.getBot(bt[1])
        if (!bot || bot.userId !== userId) return send(404, { error: "not found" })
        if (!bt[2] && req.method === "GET") return send(200, { ...bot, orders: await store.listBotOrders(bot.id, 100) })
        if (bt[2] && req.method === "POST") {
          if (bot.status === "stopped" || bot.status === "stopping") return send(200, bot)
          // Stopping only cancels and closes, so it needs no signature; revoking the permission does.
          const next: TradingBot = { ...bot, status: "stopping", stopReason: "Stopped by you" }
          await store.saveBot(next)
          return send(200, await bots.runOne(next).catch(() => next))
        }
      }
      if (route === "GET /subscriptions") {
        // Each copy with its own profit, worked out from the trades it copied (never the user's other trades).
        const [subs, orders, mids] = await Promise.all([store.listSubscriptions(userId), store.listOrders(userId), marks ? marks().catch(() => ({})) : Promise.resolve({})])
        return send(200, subs.map((s) => ({ ...s, pnl: copyPnl(orders.filter((o) => o.subscriptionId === s.id), mids as Record<string, number>) })))
      }
      if (route === "GET /orders") return send(200, await store.listOrders(userId))

      const m = url.pathname.match(/^\/subscriptions\/([\w-]+)$/)
      if (m && (req.method === "PATCH" || req.method === "DELETE")) {
        const sub = await store.getSubscription(m[1])
        if (!sub || sub.userId !== userId) return send(404, { error: "not found" })
        if (req.method === "DELETE") { await store.saveSubscription({ ...sub, status: "stopped" }); return send(200, { ok: true }) }
        const body = await readJson(req)
        if (body.status !== undefined) {
          if (!["active", "paused"].includes(body.status) || sub.status === "stopped") return send(400, { error: "invalid status" })
          sub.status = body.status
        }
        const p = parseSubscription({ ...sub, ...body })
        if (typeof p === "string") return send(400, { error: p })
        const next = { ...sub, ...p, status: sub.status }
        await store.saveSubscription(next)
        return send(200, next)
      }
      send(404, { error: "not found" })
    } catch (err) {
      send(err instanceof SyntaxError ? 400 : 500, { error: err instanceof Error ? err.message : "error" })
    }
  }
}
