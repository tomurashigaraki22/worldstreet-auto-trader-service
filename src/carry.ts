import { randomUUID } from "node:crypto"
import type { DelegationService } from "./delegation.ts"
import type { SignerProvider, TradeSigner } from "./signer.ts"
import type { Store } from "./store.ts"
import type { CarryAccount, CarryMarket, CarryMarketData } from "./venues/hyperliquid-carry-data.ts"
import type { CarryVenue } from "./venues/types.ts"
import type { CarryBot, CarryConfig, CarryOrder, CarryPair, MarketKind, Side } from "./types.ts"

/**
 * Funding carry: hold a coin on spot and short the same amount of its perp at
 * 1x. Price moves cancel out; while funding is positive the short is paid every
 * hour. The bot only enters markets whose funding has stayed positive for days,
 * and leaves when it turns, when the hedge breaks, or when the short gets near
 * liquidation. It never adds leverage and never moves money.
 */

export const HOURS_PER_YEAR = 24 * 365
/** How far back funding must look good before entering. */
export const ENTRY_LOOKBACK_HOURS = 72
/** How far back funding is averaged when deciding to leave. */
export const EXIT_LOOKBACK_HOURS = 8
/** Share of lookback hours that must have paid shorts. */
export const MIN_POSITIVE_SHARE = 0.75
/** Leave when the price is within this fraction of the short's liquidation price. */
export const LIQUIDATION_BUFFER = 0.25
/** Hyperliquid's minimum order value, plus room for price movement. */
export const MIN_LEG_USD = 12
/** Skip markets whose spot side traded less than this in 24h: too thin to enter and leave cleanly. */
export const MIN_SPOT_VOLUME_USD = 1_000_000
/** Spot buy fees come out of the bought token; hedge what actually arrives. */
export const SPOT_FEE_BUFFER = 0.001

export const DEFAULT_CONFIG: Omit<CarryConfig, "maxPairUsd"> = { minEntryApr: 0.1, exitApr: 0, maxBasisBps: 25, maxSlippageBps: 30 }

export const apr = (hourly: number) => hourly * HOURS_PER_YEAR
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0)
export const basisBps = (m: CarryMarket) => ((m.perpMid - m.spotMid) / m.spotMid) * 10_000

export interface MarketScore {
  coin: string
  eligible: boolean
  reason?: string
  /** Average funding APR over the entry lookback. */
  avgApr: number
  currentApr: number
  positiveShare: number
  basisBps: number
}

/** Would the bot enter this market now, and if not, why not. */
export function scoreMarket(m: CarryMarket, history: number[], cfg: Pick<CarryConfig, "minEntryApr" | "maxBasisBps">): MarketScore {
  const avgApr = apr(mean(history))
  const positiveShare = history.length ? history.filter((r) => r > 0).length / history.length : 0
  const base = { coin: m.coin, avgApr, currentApr: apr(m.fundingHourly), positiveShare, basisBps: basisBps(m) }
  const no = (reason: string) => ({ ...base, eligible: false, reason })
  if (history.length < ENTRY_LOOKBACK_HOURS * 0.8) return no("not enough funding history")
  if (m.spotVolumeUsd < MIN_SPOT_VOLUME_USD) return no("spot market too thin")
  if (avgApr < cfg.minEntryApr) return no("funding too low")
  if (positiveShare < MIN_POSITIVE_SHARE) return no("funding not steady")
  if (m.fundingHourly <= 0) return no("funding negative right now")
  if (Math.abs(base.basisBps) > cfg.maxBasisBps) return no("spot and perp prices too far apart")
  return { ...base, eligible: true }
}

/** Why a held pair should be closed now, or undefined to keep it. */
export function exitReason(pair: CarryPair, m: CarryMarket | undefined, recent: number[], account: CarryAccount, cfg: Pick<CarryConfig, "exitApr">): string | undefined {
  const perp = account.perps[pair.coin]
  // The short is gone (liquidated or closed by hand): the spot leg is now unhedged.
  if (pair.perpSize > 0 && (!perp || -perp.size < pair.perpSize * 0.5)) return "hedge lost"
  if (!m) return "market unavailable"
  if (perp?.liquidationPx && perp.liquidationPx > 0 && (perp.liquidationPx - m.perpMid) / m.perpMid < LIQUIDATION_BUFFER) return "short near liquidation"
  if (recent.length && apr(mean(recent)) < cfg.exitApr) return "funding turned"
  return undefined
}

const roundDown = (n: number, decimals: number) => Math.floor(n * 10 ** decimals) / 10 ** decimals

export class CarryEngine {
  private store: Store
  private delegations: DelegationService
  private signers: SignerProvider
  private venue: CarryVenue
  private data: CarryMarketData
  private now: () => number

  constructor(store: Store, delegations: DelegationService, signers: SignerProvider, venue: CarryVenue, data: CarryMarketData, now: () => number = Date.now) {
    this.store = store
    this.delegations = delegations
    this.signers = signers
    this.venue = venue
    this.data = data
    this.now = now
  }

  /** Every carry-eligible market with its current score, for the setup screen. */
  async scan(cfg: Pick<CarryConfig, "minEntryApr" | "maxBasisBps"> = DEFAULT_CONFIG): Promise<MarketScore[]> {
    const markets = await this.data.markets()
    const since = this.now() - ENTRY_LOOKBACK_HOURS * 3600_000
    const scores = await Promise.all(markets.map(async (m) => scoreMarket(m, await this.data.fundingHistory(m.coin, since), cfg)))
    return scores.sort((a, b) => b.avgApr - a.avgApr)
  }

  /** One pass over every bot that still has work. One bot's failure never blocks another. */
  async runAll(): Promise<void> {
    const bots = await this.store.workingCarryBots()
    for (const bot of bots) {
      try { await this.run(bot.id) } catch (err) {
        const fresh = await this.store.getCarryBot(bot.id)
        if (fresh) await this.store.saveCarryBot({ ...fresh, lastRunAt: this.now(), lastNote: err instanceof Error ? err.message : String(err) })
      }
    }
  }

  /** One pass for one bot: follow the grant, close what should close, maybe open one pair. */
  async run(botId: string): Promise<CarryBot | undefined> {
    let bot = await this.store.getCarryBot(botId)
    if (!bot || bot.status === "stopped") return bot
    const rec = await this.store.getSigner(bot.signerRef)
    const phase = rec ? this.delegations.phase(rec) : "closed"

    if (bot.status === "running" && phase !== "live") {
      bot = { ...bot, status: "stopping", stopReason: rec?.status === "revoked" ? "Permission revoked" : "Permission expired" }
    }
    if (phase === "closed") {
      // The key is gone for good. Anything still open is the user's to manage.
      const note = bot.pairs.length ? "Permission ended with positions still open. Close them from your account." : undefined
      bot = { ...bot, status: "stopped", stopReason: bot.stopReason ?? "Permission ended", lastRunAt: this.now(), lastNote: note }
      await this.store.saveCarryBot(bot)
      return bot
    }

    const [markets, account] = await Promise.all([this.data.markets(), this.data.account(rec!.masterAddress)])
    const byCoin = new Map(markets.map((m) => [m.coin, m]))
    const recentSince = this.now() - EXIT_LOOKBACK_HOURS * 3600_000

    const kept: CarryPair[] = []
    for (const pair of bot.pairs) {
      const m = byCoin.get(pair.coin)
      const why = bot.status === "stopping" ? "stopping" : exitReason(pair, m, m ? await this.data.fundingHistory(pair.coin, recentSince) : [], account, bot.config)
      if (!why) { kept.push(pair); continue }
      const left = m ? await this.closePair(bot, pair, m, why) : pair
      if (left) kept.push(left)
    }
    bot = { ...bot, pairs: kept }

    let note: string | undefined
    if (bot.status === "running") note = await this.maybeOpen(bot, byCoin, account, rec!.grant.maxOrderUsd)
    else if (!bot.pairs.length) bot = { ...bot, status: "stopped" }

    bot = { ...bot, lastRunAt: this.now(), lastNote: note }
    await this.store.saveCarryBot(bot)
    return bot
  }

  private async maybeOpen(bot: CarryBot, byCoin: Map<string, CarryMarket>, account: CarryAccount, grantMaxOrderUsd: number): Promise<string | undefined> {
    const used = bot.pairs.reduce((n, p) => n + p.spotEntryUsd + p.perpEntryUsd, 0)
    const legUsd = Math.min(bot.config.maxPairUsd, grantMaxOrderUsd, (bot.allocationUsd - used) / 2, account.spotUsdc * 0.98, account.perpFreeUsd * 0.9)
    if (legUsd < MIN_LEG_USD) {
      if (bot.allocationUsd - used < MIN_LEG_USD * 2) return "Fully invested"
      return account.spotUsdc < MIN_LEG_USD ? "Waiting for USDC in your spot balance" : "Waiting for USDC in your futures balance"
    }
    const held = new Set(bot.pairs.map((p) => p.coin))
    const since = this.now() - ENTRY_LOOKBACK_HOURS * 3600_000
    const candidates: MarketScore[] = []
    for (const coin of bot.coins) {
      const m = byCoin.get(coin)
      if (!m || held.has(coin)) continue
      candidates.push(scoreMarket(m, await this.data.fundingHistory(coin, since), bot.config))
    }
    const best = candidates.filter((c) => c.eligible).sort((a, b) => b.avgApr - a.avgApr)[0]
    if (!best) return "No market pays enough right now"
    const pair = await this.openPair(bot, byCoin.get(best.coin)!, legUsd)
    if (pair) bot.pairs.push(pair)
    return pair ? undefined : "Entry did not complete; will retry"
  }

  private async record(bot: CarryBot, o: Omit<CarryOrder, "id" | "botId" | "userId" | "ts">) {
    await this.store.saveCarryOrder({ ...o, id: randomUUID(), botId: bot.id, userId: bot.userId, ts: this.now() })
  }

  /** Authorize against the grant, place an IOC order, and give the grant budget back if it fails. */
  private async trade(bot: CarryBot, signer: TradeSigner, coin: string, action: CarryOrder["action"], o: { kind: MarketKind; symbol: string; side: Side; size: number; price: number; reduceOnly: boolean; notionalUsd: number }, why?: string) {
    const auth = await this.delegations.authorize(bot.signerRef, { venue: this.venue.id, kind: o.kind, symbol: o.symbol, notionalUsd: o.notionalUsd, reduceOnly: o.reduceOnly })
    if (!auth.ok) {
      await this.record(bot, { coin, action, kind: o.kind, side: o.side, status: "skipped", reason: `delegation: ${auth.reason}`, size: 0, price: o.price })
      return undefined
    }
    const slip = bot.config.maxSlippageBps / 10_000
    const limitPrice = o.side === "buy" ? o.price * (1 + slip) : o.price * (1 - slip)
    try {
      const fill = await this.venue.placeOrder(signer, { kind: o.kind, symbol: o.symbol, side: o.side, size: o.size, limitPrice, reduceOnly: o.reduceOnly })
      await this.record(bot, { coin, action, kind: o.kind, side: o.side, status: "filled", reason: why, size: fill.filledSize, price: fill.avgPrice })
      return fill
    } catch (err) {
      await auth.release().catch(() => {})
      await this.record(bot, { coin, action, kind: o.kind, side: o.side, status: "failed", reason: err instanceof Error ? err.message : String(err), size: o.size, price: o.price })
      return undefined
    }
  }

  /** Buy spot, then short what actually arrived. If the short fails, sell the spot back. */
  private async openPair(bot: CarryBot, m: CarryMarket, legUsd: number): Promise<CarryPair | undefined> {
    const signer = await this.signers.get(bot.signerRef)
    const perpDecimals = (await this.venue.szDecimals("perp", m.coin)) ?? 4
    try { await this.venue.updateLeverage(signer, m.coin, 1, false) } catch (err) {
      await this.record(bot, { coin: m.coin, action: "open", kind: "perp", side: "sell", status: "failed", reason: `could not set 1x: ${err instanceof Error ? err.message : String(err)}`, size: 0, price: m.perpMid })
      return undefined
    }
    const spotFill = await this.trade(bot, signer, m.coin, "open", { kind: "spot", symbol: m.spotToken, side: "buy", size: legUsd / m.spotMid, price: m.spotMid, reduceOnly: false, notionalUsd: legUsd })
    if (!spotFill) return undefined
    const spotSize = spotFill.filledSize * (1 - SPOT_FEE_BUFFER)
    const perpSize = roundDown(spotSize, perpDecimals)
    const perpFill = perpSize * m.perpMid >= MIN_LEG_USD - 2
      ? await this.trade(bot, signer, m.coin, "open", { kind: "perp", symbol: m.coin, side: "sell", size: perpSize, price: m.perpMid, reduceOnly: false, notionalUsd: perpSize * m.perpMid })
      : undefined
    const pair: CarryPair = { coin: m.coin, spotToken: m.spotToken, spotSize, perpSize: perpFill?.filledSize ?? 0, spotEntryUsd: spotFill.filledSize * spotFill.avgPrice, perpEntryUsd: (perpFill?.filledSize ?? 0) * (perpFill?.avgPrice ?? 0), openedAt: this.now() }
    if (!perpFill) {
      // Never leave spot unhedged: unwind it. If even that fails, keep it so the next pass retries.
      return this.closePair(bot, pair, m, "short did not fill")
    }
    // A partial short: trim spot to match so the pair stays hedged.
    const excess = pair.spotSize - pair.perpSize
    if (excess * m.spotMid >= MIN_LEG_USD) {
      const close = await this.signers.get(bot.signerRef, { closeOnly: true })
      const trim = await this.trade(bot, close, m.coin, "rebalance", { kind: "spot", symbol: m.spotToken, side: "sell", size: excess, price: m.spotMid, reduceOnly: true, notionalUsd: (excess / pair.spotSize) * pair.spotEntryUsd })
      if (trim) {
        pair.spotEntryUsd *= (pair.spotSize - trim.filledSize) / pair.spotSize
        pair.spotSize -= trim.filledSize
      }
    }
    return pair
  }

  /**
   * Close the short first (so the account never holds a naked short), then sell
   * the spot. Returns whatever is still open, for the next pass to retry.
   * Uses the close-only key, so it also works during the grant's wind-down.
   */
  private async closePair(bot: CarryBot, pair: CarryPair, m: CarryMarket, reason: string): Promise<CarryPair | undefined> {
    const signer = await this.signers.get(bot.signerRef, { closeOnly: true })
    let left = { ...pair }
    if (left.perpSize * m.perpMid >= 1) {
      const fill = await this.trade(bot, signer, pair.coin, "close", { kind: "perp", symbol: pair.coin, side: "buy", size: left.perpSize, price: m.perpMid, reduceOnly: true, notionalUsd: left.perpEntryUsd }, reason)
      if (!fill) return left
      const rest = Math.max(0, left.perpSize - fill.filledSize)
      left = { ...left, perpEntryUsd: left.perpSize ? (left.perpEntryUsd * rest) / left.perpSize : 0, perpSize: rest }
      if (rest * m.perpMid >= 1) return left
    }
    left = { ...left, perpSize: 0, perpEntryUsd: 0 }
    // Below the venue minimum the spot can't be sold; it stays in the account as dust.
    if (left.spotSize * m.spotMid >= MIN_LEG_USD - 2) {
      const fill = await this.trade(bot, signer, pair.coin, "close", { kind: "spot", symbol: pair.spotToken, side: "sell", size: left.spotSize, price: m.spotMid, reduceOnly: true, notionalUsd: left.spotEntryUsd }, reason)
      if (!fill) return left
      const rest = Math.max(0, left.spotSize - fill.filledSize)
      if (rest * m.spotMid >= MIN_LEG_USD - 2) return { ...left, spotEntryUsd: (left.spotEntryUsd * rest) / left.spotSize, spotSize: rest }
    }
    return undefined
  }

  /** Funding the bot's coins have paid this user since the bot started. */
  async earnings(bot: CarryBot): Promise<number | undefined> {
    const rec = await this.store.getSigner(bot.signerRef)
    if (!rec) return undefined
    return this.data.fundingEarned(rec.masterAddress, bot.coins, bot.createdAt)
  }
}
