import { SPOT_FOR_PERP } from "../markets.ts"

/** One perp coin and the spot token paired with it, priced now. */
export interface CarryMarket {
  coin: string
  spotToken: string
  perpMid: number
  spotMid: number
  /** Funding paid per hour, as a fraction (positive: longs pay shorts). */
  fundingHourly: number
  /** USD traded on the spot market in the last 24h: how much a pair can enter and leave without moving the price. */
  spotVolumeUsd: number
}

export interface CarryAccount {
  /** USDC free in the perp account. */
  perpFreeUsd: number
  /** USDC free in the spot account. */
  spotUsdc: number
  /** Spot token balances (free, not on hold). */
  spot: Record<string, number>
  /** Perp positions: size is signed (short < 0). */
  perps: Record<string, { size: number; liquidationPx: number | null }>
}

/** Read-only market and account data the carry strategy works from. */
export interface CarryMarketData {
  markets(): Promise<CarryMarket[]>
  /** Hourly funding rates since `sinceMs`, oldest first. */
  fundingHistory(coin: string, sinceMs: number): Promise<number[]>
  account(address: string): Promise<CarryAccount>
  /** USDC received (or paid, if negative) in funding on these coins since `sinceMs`. */
  fundingEarned(address: string, coins: string[], sinceMs: number): Promise<number>
}

export class HyperliquidCarryData implements CarryMarketData {
  private apiUrl: string
  private fetchFn: typeof fetch

  constructor(opts: { apiUrl?: string; fetch?: typeof fetch } = {}) {
    this.apiUrl = opts.apiUrl ?? "https://api.hyperliquid.xyz"
    this.fetchFn = opts.fetch ?? fetch
  }

  private async info(body: unknown): Promise<any> {
    const res = await this.fetchFn(`${this.apiUrl}/info`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
    if (!res.ok) throw new Error(`Hyperliquid info HTTP ${res.status}`)
    return res.json()
  }

  async markets(): Promise<CarryMarket[]> {
    const [[meta, perpCtxs], [spotMeta, spotCtxs]] = await Promise.all([
      this.info({ type: "metaAndAssetCtxs" }),
      this.info({ type: "spotMetaAndAssetCtxs" }),
    ])
    const tokenName = new Map<number, string>(spotMeta.tokens.map((t: any) => [t.index, t.name]))
    // Spot contexts are NOT in universe order: match them by pair name ("@142").
    const spotCtx = new Map<string, any>(spotCtxs.map((c: any) => [c.coin, c]))
    // Spot price per base token, USDC-quoted pairs only.
    const spotMid = new Map<string, number>()
    const spotVol = new Map<string, number>()
    for (const pair of spotMeta.universe) {
      const [base, quote] = pair.tokens
      if (tokenName.get(quote) !== "USDC") continue
      const ctx = spotCtx.get(pair.name)
      const px = Number(ctx?.midPx ?? ctx?.markPx)
      if (px > 0) { spotMid.set(tokenName.get(base)!, px); spotVol.set(tokenName.get(base)!, Number(ctx?.dayNtlVlm ?? 0)) }
    }
    const out: CarryMarket[] = []
    meta.universe.forEach((u: any, i: number) => {
      const spotToken = SPOT_FOR_PERP[u.name]
      if (!spotToken || u.isDelisted) return
      const ctx = perpCtxs[i]
      const perpMid = Number(ctx?.midPx ?? ctx?.markPx)
      const sMid = spotMid.get(spotToken)
      if (!(perpMid > 0) || !sMid) return
      out.push({ coin: u.name, spotToken, perpMid, spotMid: sMid, fundingHourly: Number(ctx.funding), spotVolumeUsd: spotVol.get(spotToken) ?? 0 })
    })
    return out
  }

  async fundingHistory(coin: string, sinceMs: number): Promise<number[]> {
    const rows: Array<{ fundingRate: string; time: number }> = await this.info({ type: "fundingHistory", coin, startTime: sinceMs })
    return rows.sort((a, b) => a.time - b.time).map((r) => Number(r.fundingRate))
  }

  async account(address: string): Promise<CarryAccount> {
    const [perp, spot] = await Promise.all([
      this.info({ type: "clearinghouseState", user: address }),
      this.info({ type: "spotClearinghouseState", user: address }),
    ])
    const balances: Record<string, number> = {}
    for (const b of spot.balances ?? []) balances[b.coin] = Number(b.total) - Number(b.hold ?? 0)
    const perps: CarryAccount["perps"] = {}
    for (const { position: p } of perp.assetPositions ?? []) {
      perps[p.coin] = { size: Number(p.szi), liquidationPx: p.liquidationPx == null ? null : Number(p.liquidationPx) }
    }
    return { perpFreeUsd: Number(perp.withdrawable ?? 0), spotUsdc: balances.USDC ?? 0, spot: balances, perps }
  }

  async fundingEarned(address: string, coins: string[], sinceMs: number): Promise<number> {
    const rows: Array<{ delta: { type: string; coin: string; usdc: string } }> = await this.info({ type: "userFunding", user: address, startTime: sinceMs })
    const wanted = new Set(coins)
    return rows.reduce((n, r) => (r.delta?.type === "funding" && wanted.has(r.delta.coin) ? n + Number(r.delta.usdc) : n), 0)
  }
}
