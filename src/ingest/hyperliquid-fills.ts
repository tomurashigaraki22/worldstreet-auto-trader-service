import type { CopyEngine } from "../engine.ts"
import type { Store } from "../store.ts"
import type { Leader, LeaderEvent } from "../types.ts"

/** Raw row from Hyperliquid's userFillsByTime. */
export interface HlFill {
  coin: string; px: string; sz: string; side: "B" | "A"; time: number
  startPosition: string; dir: string; oid: number; tid: number
}

/**
 * Collapse the fills of each order into one leader trade (a market order fills in
 * many pieces), and split a position flip into its close and its open.
 * `kindOf` / `symbolOf` translate Hyperliquid coin names ("@107" is spot).
 */
export function normalizeFills(
  leader: Leader,
  fills: HlFill[],
  equityUsd: number,
  resolve: (coin: string) => { kind: "spot" | "perp"; symbol: string } | undefined,
): LeaderEvent[] {
  const byOrder = new Map<number, HlFill[]>()
  for (const f of [...fills].sort((a, b) => a.time - b.time || a.tid - b.tid)) {
    const g = byOrder.get(f.oid) ?? []
    g.push(f)
    byOrder.set(f.oid, g)
  }
  const events: LeaderEvent[] = []
  for (const group of byOrder.values()) {
    const first = group[0]
    const market = resolve(first.coin)
    if (!market) continue
    const size = group.reduce((n, f) => n + Number(f.sz), 0)
    const price = group.reduce((n, f) => n + Number(f.sz) * Number(f.px), 0) / size
    const side = first.side === "B" ? "buy" : "sell"
    const before = Number(first.startPosition)
    const base = { leaderId: leader.id, venue: "hyperliquid", kind: market.kind, symbol: market.symbol, side, price, leaderEquityUsd: equityUsd, ts: first.time } as const
    const id = `hl:${leader.address}:${first.oid}:${first.tid}`
    const flips = market.kind === "perp" && first.dir.includes(">")
    if (flips) {
      const closeSize = Math.min(size, Math.abs(before))
      events.push({ ...base, id: `${id}:c`, size: closeSize, reduceOnly: true, leaderPositionBefore: before })
      if (size - closeSize > 0) events.push({ ...base, id: `${id}:o`, size: size - closeSize, reduceOnly: false, leaderPositionBefore: 0 })
    } else {
      events.push({ ...base, id, size, reduceOnly: market.kind === "perp" && first.dir.startsWith("Close"), leaderPositionBefore: before })
    }
  }
  return events
}

export interface IngestorOptions { apiUrl?: string; fetch?: typeof fetch; now?: () => number; onError?: (leaderId: string, err: unknown) => void }

export class HyperliquidFillIngestor {
  private store: Store
  private engine: CopyEngine
  private apiUrl: string
  private fetchFn: typeof fetch
  private now: () => number
  private onError: (leaderId: string, err: unknown) => void
  private timer?: ReturnType<typeof setInterval>
  private running = false
  private spotNames?: Promise<Map<string, string>>

  constructor(store: Store, engine: CopyEngine, opts: IngestorOptions = {}) {
    this.store = store
    this.engine = engine
    this.apiUrl = opts.apiUrl ?? "https://api.hyperliquid.xyz"
    this.fetchFn = opts.fetch ?? fetch
    this.now = opts.now ?? Date.now
    this.onError = opts.onError ?? ((id, e) => console.error(`ingest ${id}:`, e))
  }

  private async info(body: unknown): Promise<any> {
    const res = await this.fetchFn(`${this.apiUrl}/info`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
    if (!res.ok) throw new Error(`info ${res.status}`)
    return res.json()
  }

  /** "@107" / "PURR/USDC" -> base token name, as the adapter keys spot markets. */
  private loadSpotNames(): Promise<Map<string, string>> {
    this.spotNames ??= this.info({ type: "spotMeta" }).then((m) => {
      // Pairs name their tokens by token index, which is not always the token's
      // position in the list. Look tokens up by index, and skip any pair whose
      // token is missing rather than failing every leader's poll.
      const byIndex = new Map<number, string>()
      for (const [i, t] of (m.tokens ?? []).entries()) byIndex.set(typeof t?.index === "number" ? t.index : i, t?.name)
      const map = new Map<string, string>()
      for (const p of m.universe ?? []) {
        const name = byIndex.get(p?.tokens?.[0])
        if (p?.name && name) map.set(p.name, name)
      }
      return map
    })
    this.spotNames.catch(() => { this.spotNames = undefined })
    return this.spotNames
  }

  /** Leader equity for sizing, cached a minute: it moves slowly next to how often busy leaders trade. */
  private equityCache = new Map<string, { at: number; v: number }>()
  private async equityUsd(address: string): Promise<number> {
    const hit = this.equityCache.get(address)
    if (hit && this.now() - hit.at < 60_000) return hit.v
    const [perp, spot] = await Promise.all([this.info({ type: "clearinghouseState", user: address }), this.info({ type: "spotClearinghouseState", user: address })])
    const usdc = (spot.balances ?? []).find((b: any) => b.coin === "USDC")
    const v = Number(perp.marginSummary?.accountValue ?? 0) + Number(usdc?.total ?? 0)
    this.equityCache.set(address, { at: this.now(), v })
    return v
  }

  /** Poll one leader. The first poll only plants the cursor so history is never copied. */
  async pollLeader(leader: Leader): Promise<number> {
    if (leader.cursor === undefined) {
      await this.store.setLeaderCursor(leader.id, this.now())
      return 0
    }
    const fills: HlFill[] = await this.info({ type: "userFillsByTime", user: leader.address, startTime: leader.cursor })
    return this.processFills(leader, fills)
  }

  /** Turn fills (polled or pushed) into copy events. Only fills at or after the cursor count. */
  async processFills(leader: Leader, all: HlFill[]): Promise<number> {
    if (leader.cursor === undefined) return 0
    const fills = all.filter((f) => f.time >= leader.cursor!)
    if (!fills.length) return 0
    const spotNames = await this.loadSpotNames()
    const events = normalizeFills(leader, fills, await this.equityUsd(leader.address), (coin) => {
      if (coin.startsWith("@") || coin.includes("/")) { const n = spotNames.get(coin); return n ? { kind: "spot", symbol: n } : undefined }
      return { kind: "perp", symbol: coin }
    })
    for (const e of events) await this.engine.handleLeaderEvent(e)
    // Advance only after the engine has seen the events; replays are absorbed by idempotency keys.
    await this.store.setLeaderCursor(leader.id, Math.max(...fills.map((f) => f.time)))
    return events.length
  }

  /* One poll per leader at a time; a request that arrives mid-poll runs once more after. */
  private busy = new Set<string>()
  private again = new Set<string>()
  /** Pushed fills waiting for this leader's turn. */
  private pushed = new Map<string, HlFill[]>()
  private async pollGuarded(leader: Leader, fills?: HlFill[]) {
    if (fills) this.pushed.set(leader.id, [...(this.pushed.get(leader.id) ?? []), ...fills])
    else this.again.add(leader.id)
    if (this.busy.has(leader.id)) return
    this.busy.add(leader.id)
    try {
      while (this.again.has(leader.id) || this.pushed.has(leader.id)) {
        const fresh = (await this.store.getLeader(leader.id)) ?? leader
        const batch = this.pushed.get(leader.id)
        this.pushed.delete(leader.id)
        const poll = this.again.delete(leader.id)
        try {
          // Pushed fills need no request; a sweep asks the venue for anything missed.
          if (batch?.length) await this.processFills(fresh, batch)
          if (poll) await this.pollLeader((await this.store.getLeader(leader.id)) ?? fresh)
        } catch (err) { this.onError(leader.id, err) }
      }
    } finally { this.busy.delete(leader.id) }
  }

  async pollOnce(): Promise<void> {
    if (this.running) return
    this.running = true
    try {
      for (const leader of await this.store.activeLeaders()) await this.pollGuarded(leader)
    } finally { this.running = false }
  }

  /* Live trigger: the venue's websocket pushes each leader's fills the moment
     they happen, without using the request budget. On a push we poll that one
     leader right away (the REST poll stays the single source of truth, with its
     cursor and idempotency); the slow sweep in start() is only a backup. */
  private ws?: WebSocket
  private wsSubs = new Set<string>()
  private wsRetry = 0
  private wsPing?: ReturnType<typeof setInterval>
  private wsRefresh?: ReturnType<typeof setInterval>
  private debounce = new Map<string, ReturnType<typeof setTimeout>>()
  private burst = new Map<string, HlFill[]>()
  private stopped = false

  private async subscribeLeaders() {
    const ws = this.ws
    if (!ws || ws.readyState !== WebSocket.OPEN) return
    for (const l of await this.store.activeLeaders()) {
      if (this.wsSubs.has(l.address)) continue
      ws.send(JSON.stringify({ method: "subscribe", subscription: { type: "userFills", user: l.address } }))
      this.wsSubs.add(l.address)
    }
  }

  private connectWs() {
    if (this.stopped || typeof WebSocket === "undefined") return
    const url = this.apiUrl.replace(/^http/, "ws") + "/ws"
    const ws = new WebSocket(url)
    this.ws = ws
    ws.onopen = () => {
      this.wsRetry = 0
      this.wsSubs.clear()
      void this.subscribeLeaders()
      clearInterval(this.wsPing); clearInterval(this.wsRefresh)
      this.wsPing = setInterval(() => ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify({ method: "ping" })), 50_000)
      this.wsRefresh = setInterval(() => void this.subscribeLeaders(), 60_000) // picks up newly added leaders
    }
    ws.onmessage = (ev) => {
      let m: any
      try { m = JSON.parse(String(ev.data)) } catch { return }
      if (m?.channel !== "userFills" || m.data?.isSnapshot || !m.data?.fills?.length) return
      const user = String(m.data.user ?? "").toLowerCase()
      // The push carries the fills themselves. Collect a burst briefly (one order
      // often fills in pieces) so the pieces merge into one copied trade.
      this.burst.set(user, [...(this.burst.get(user) ?? []), ...(m.data.fills as HlFill[])])
      clearTimeout(this.debounce.get(user))
      this.debounce.set(user, setTimeout(async () => {
        this.debounce.delete(user)
        const fills = this.burst.get(user) ?? []
        this.burst.delete(user)
        const leader = (await this.store.activeLeaders()).find((l) => l.address === user)
        if (leader && fills.length) await this.pollGuarded(leader, fills)
      }, 400))
    }
    ws.onclose = () => {
      clearInterval(this.wsPing); clearInterval(this.wsRefresh)
      if (this.stopped) return
      setTimeout(() => this.connectWs(), Math.min(30_000, 1000 * 2 ** this.wsRetry++))
    }
    ws.onerror = () => { try { ws.close() } catch { /* closing anyway */ } }
  }

  /** Live pushes plus a slow backup sweep (default once a minute). */
  start(intervalMs = 60_000) {
    this.stopped = false
    this.connectWs()
    this.timer ??= setInterval(() => void this.pollOnce(), intervalMs)
  }
  stop() {
    this.stopped = true
    if (this.timer) clearInterval(this.timer); this.timer = undefined
    clearInterval(this.wsPing); clearInterval(this.wsRefresh)
    this.ws?.close()
  }
}
