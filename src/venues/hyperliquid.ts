import type { TradeSigner } from "../signer.ts"
import type { VenueAdapter, VenueFill, VenueOrder } from "./types.ts"

interface AssetInfo { index: number; szDecimals: number; kind: "spot" | "perp" }

export interface HyperliquidOptions {
  apiUrl?: string
  fetch?: typeof fetch
  now?: () => number
}

/** Hyperliquid prices: at most 5 significant figures and (6|8) - szDecimals decimals. */
export function formatPrice(price: number, szDecimals: number, kind: "spot" | "perp"): string {
  const maxDecimals = (kind === "perp" ? 6 : 8) - szDecimals
  const sig = Number(price.toPrecision(5))
  return sig.toFixed(Math.max(0, maxDecimals)).replace(/\.?0+$/, "") || "0"
}

export function formatSize(size: number, szDecimals: number): string {
  const f = 10 ** szDecimals
  return (Math.floor(size * f) / f).toFixed(szDecimals).replace(/\.?0+$/, "") || "0"
}

export class HyperliquidAdapter implements VenueAdapter {
  id = "hyperliquid"
  private assets?: Promise<Map<string, AssetInfo>>
  private apiUrl: string
  private fetchFn: typeof fetch
  private now: () => number
  private lastNonce = 0

  constructor(opts: HyperliquidOptions = {}) {
    this.apiUrl = opts.apiUrl ?? "https://api.hyperliquid.xyz"
    this.fetchFn = opts.fetch ?? fetch
    this.now = opts.now ?? Date.now
  }

  private async post(path: string, body: unknown): Promise<any> {
    const res = await this.fetchFn(`${this.apiUrl}${path}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    })
    if (!res.ok) throw new Error(`Hyperliquid ${path} HTTP ${res.status}`)
    return res.json()
  }

  private loadAssets(): Promise<Map<string, AssetInfo>> {
    this.assets ??= (async () => {
      const [meta, spot] = await Promise.all([this.post("/info", { type: "meta" }), this.post("/info", { type: "spotMeta" })])
      const map = new Map<string, AssetInfo>()
      meta.universe.forEach((u: any, i: number) => map.set(`perp:${u.name}`, { index: i, szDecimals: u.szDecimals, kind: "perp" }))
      for (const pair of spot.universe) {
        const base = spot.tokens[pair.tokens[0]]
        map.set(`spot:${base.name}`, { index: 10000 + pair.index, szDecimals: base.szDecimals, kind: "spot" })
      }
      return map
    })()
    this.assets.catch(() => { this.assets = undefined })
    return this.assets
  }

  /** Agent nonces must be unique per key; two orders in the same millisecond would collide. */
  private nextNonce(): number {
    this.lastNonce = Math.max(this.now(), this.lastNonce + 1)
    return this.lastNonce
  }

  /** Size decimals of a market, so a hedge leg can be rounded the same way the venue will. */
  async szDecimals(kind: "spot" | "perp", symbol: string): Promise<number | undefined> {
    return (await this.loadAssets()).get(`${kind}:${symbol}`)?.szDecimals
  }

  /** Set a perp market's leverage and margin mode. Carry uses 1x isolated. */
  async updateLeverage(signer: TradeSigner, coin: string, leverage: number, isCross: boolean): Promise<void> {
    const asset = (await this.loadAssets()).get(`perp:${coin}`)
    if (!asset) throw new Error(`Unknown perp market ${coin}`)
    const action = { type: "updateLeverage", asset: asset.index, isCross, leverage }
    const nonce = this.nextNonce()
    const signature = await signer.signTrade(action, nonce)
    const res = await this.post("/exchange", { action, nonce, signature })
    if (res.status !== "ok") throw new Error(`Hyperliquid rejected leverage change: ${JSON.stringify(res)}`)
  }

  async placeOrder(signer: TradeSigner, order: VenueOrder): Promise<VenueFill> {
    const asset = (await this.loadAssets()).get(`${order.kind}:${order.symbol}`)
    if (!asset) throw new Error(`Unknown ${order.kind} market ${order.symbol}`)
    const size = formatSize(order.size, asset.szDecimals)
    if (Number(size) <= 0) throw new Error("Order size rounds to zero")
    const action = {
      type: "order",
      orders: [{ a: asset.index, b: order.side === "buy", p: formatPrice(order.limitPrice, asset.szDecimals, asset.kind), s: size, r: asset.kind === "perp" && order.reduceOnly, t: { limit: { tif: "Ioc" } } }],
      grouping: "na",
    }
    const nonce = this.nextNonce()
    const signature = await signer.signTrade(action, nonce)
    const res = await this.post("/exchange", { action, nonce, signature })
    if (res.status !== "ok") throw new Error(`Hyperliquid rejected order: ${JSON.stringify(res)}`)
    const status = res.response.data.statuses[0]
    if (status.error) throw new Error(`Hyperliquid order error: ${status.error}`)
    if (status.filled) return { filledSize: Number(status.filled.totalSz), avgPrice: Number(status.filled.avgPx), venueOrderId: String(status.filled.oid) }
    throw new Error("Order not filled (IOC expired)")
  }
}
