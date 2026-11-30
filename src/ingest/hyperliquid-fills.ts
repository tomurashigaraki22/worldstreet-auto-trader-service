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

  private async equityUsd(address: string): Promise<number> {
    const [perp, spot] = await Promise.all([this.info({ type: "clearinghouseState", user: address }), this.info({ type: "spotClearinghouseState", user: address })])
    const usdc = (spot.balances ?? []).find((b: any) => b.coin === "USDC")
    return Number(perp.marginSummary?.accountValue ?? 0) + Number(usdc?.total ?? 0)
  }

  /** Poll one leader. The first poll only plants the cursor so history is never copied. */
  async pollLeader(leader: Leader): Promise<number> {
    if (leader.cursor === undefined) {
      await this.store.setLeaderCursor(leader.id, this.now())
      return 0
    }
    const fills: HlFill[] = await this.info({ type: "userFillsByTime", user: leader.address, startTime: leader.cursor })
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

  async pollOnce(): Promise<void> {
    if (this.running) return
    this.running = true
    try {
      for (const leader of await this.store.activeLeaders()) {
        try { await this.pollLeader(leader) } catch (err) { this.onError(leader.id, err) }
      }
    } finally { this.running = false }
  }

  start(intervalMs = 2000) { this.timer ??= setInterval(() => void this.pollOnce(), intervalMs) }
  stop() { if (this.timer) clearInterval(this.timer); this.timer = undefined }
}
