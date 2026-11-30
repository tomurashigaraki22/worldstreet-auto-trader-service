/**
 * Track records for the copy-trading leader board, from the venue's public
 * account data: 30-day P&L and ROI, all-time P&L, equity, 30-day win rate,
 * open positions and recent trades. Cached for a few minutes per leader.
 */
export interface LeaderStats {
  equityUsd: number
  pnl30d: number
  roi30d: number | null
  pnlAllTime: number
  winRate30d: number | null
  trades30d: number
  /** Cumulative P&L over 30 days, [ms, usd]. */
  curve30d: [number, number][]
  positions: { coin: string; side: "long" | "short"; sizeUsd: number; leverage: number; pnl: number }[]
  recent: { coin: string; dir: string; price: number; size: number; pnl: number; time: number }[]
}

const TTL = 5 * 60_000

export class HyperliquidLeaderStats {
  private cache = new Map<string, { at: number; v: LeaderStats }>()
  private apiUrl: string
  private fetchFn: typeof fetch
  constructor(opts: { apiUrl?: string; fetch?: typeof fetch } = {}) {
    this.apiUrl = opts.apiUrl ?? "https://api.hyperliquid.xyz"
    this.fetchFn = opts.fetch ?? fetch
  }
  private async info(body: unknown): Promise<any> {
    const r = await this.fetchFn(`${this.apiUrl}/info`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
    if (!r.ok) throw new Error(`Hyperliquid info HTTP ${r.status}`)
    return r.json()
  }

  /** Fresh stats, or the last good ones if a refresh fails (the venue throttles bursts). */
  async get(address: string): Promise<LeaderStats> {
    const hit = this.cache.get(address)
    if (hit && Date.now() - hit.at < TTL) return hit.v
    try { return await this.load(address) }
    catch (err) { if (hit) return hit.v; throw err }
  }

  private async load(address: string): Promise<LeaderStats> {
    const since = Date.now() - 30 * 86_400_000
    const [portfolio, state, fills] = await Promise.all([
      this.info({ type: "portfolio", user: address }),
      this.info({ type: "clearinghouseState", user: address }),
      this.info({ type: "userFillsByTime", user: address, startTime: since, aggregateByTime: true }),
    ])
    const win = (k: string) => (portfolio as [string, any][]).find(([n]) => n === k)?.[1]
    const month = win("perpMonth") ?? win("month")
    const all = win("perpAllTime") ?? win("allTime")
    const pnl: [number, number][] = (month?.pnlHistory ?? []).map(([t, v]: [number, string]) => [t, Number(v)])
    const eq: [number, number][] = (month?.accountValueHistory ?? []).map(([t, v]: [number, string]) => [t, Number(v)])
    const pnl30d = pnl.length ? pnl[pnl.length - 1][1] - pnl[0][1] : 0
    const start = eq[0]?.[1] ?? 0
    const closes = (fills as any[]).filter((f) => Number(f.closedPnl) !== 0)
    const v: LeaderStats = {
      equityUsd: Number(state?.marginSummary?.accountValue ?? eq[eq.length - 1]?.[1] ?? 0),
      pnl30d, roi30d: start > 0 ? pnl30d / start : null,
      pnlAllTime: (() => { const h = all?.pnlHistory ?? []; return h.length ? Number(h[h.length - 1][1]) : 0 })(),
      winRate30d: closes.length ? closes.filter((f) => Number(f.closedPnl) > 0).length / closes.length : null,
      trades30d: closes.length,
      curve30d: pnl.map(([t, x]) => [t, x - (pnl[0]?.[1] ?? 0)]),
      positions: ((state?.assetPositions ?? []) as any[]).map((a) => a.position).filter((p) => Number(p?.szi)).map((p) => ({
        coin: p.coin, side: Number(p.szi) > 0 ? "long" as const : "short" as const, sizeUsd: Math.abs(Number(p.positionValue ?? 0)), leverage: Number(p.leverage?.value ?? 1), pnl: Number(p.unrealizedPnl ?? 0),
      })),
      recent: (fills as any[]).slice(-20).reverse().map((f) => ({ coin: f.coin, dir: f.dir ?? (f.side === "B" ? "Buy" : "Sell"), price: Number(f.px), size: Number(f.sz), pnl: Number(f.closedPnl ?? 0), time: Number(f.time) })),
    }
    this.cache.set(address, { at: Date.now(), v })
    return v
  }
}
