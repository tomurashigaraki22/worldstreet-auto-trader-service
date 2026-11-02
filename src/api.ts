import { randomUUID, timingSafeEqual } from "node:crypto"
import type { IncomingMessage, ServerResponse } from "node:http"
import type { CopyEngine } from "./engine.ts"
import type { Store } from "./store.ts"
import type { DelegationService } from "./delegation.ts"
import type { LeaderEvent, MarketKind, Subscription } from "./types.ts"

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

export function createHandler(store: Store, engine: CopyEngine, delegations: DelegationService, serviceToken: string) {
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
            maxDailyNotionalUsd: b.maxDailyNotionalUsd, expiresInDays: b.expiresInDays ?? 30 } }))
        } catch (e) { return send(400, { error: (e as Error).message }) }
      }
      if (route === "GET /delegations") return send(200, (await store.listSigners(userId)).map(({ ciphertext, ...pub }) => pub))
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
      if (route === "GET /leaders") return send(200, (await store.activeLeaders()).map((l) => ({ id: l.id, displayName: l.displayName ?? l.id, venue: l.venue })))
      if (route === "GET /subscriptions") return send(200, await store.listSubscriptions(userId))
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
