import { randomUUID } from "node:crypto"
import type { DelegationService } from "./delegation.ts"
import type { SignerProvider, TradeSigner } from "./signer.ts"
import type { Store } from "./store.ts"
import type { BotVenue } from "./venues/types.ts"
import type { BotOrder, DcaConfig, GridConfig, GridSlot, MarketKind, Side, SignerRecord, TradingBot } from "./types.ts"

/**
 * DCA and grid bots. Both run under a user-signed, capped, trade-only
 * delegation, like copy trading and the carry bot: every order is checked
 * against the grant first, and the key can never move money.
 *
 * DCA: buy `amountUsd` of one spot coin every `intervalHours`, optionally
 * only while the price is under `maxPrice`, optionally `maxRuns` times.
 *
 * Grid (long): `grids` equal gaps between `lower` and `upper`. Resting buys sit
 * on the levels below the price and resting sells on the levels above it (the
 * coin for those sells is bought at market when the grid starts). When a buy
 * fills, a sell goes up one level above it; when a sell fills, a buy goes up one
 * level below it. Each buy→sell round trip earns one gap. Stopping cancels the
 * grid's orders and, if asked, sells what it holds.
 */

/** Smallest order the venue accepts is $10; keep a little headroom. */
export const MIN_ORDER_USD = 11
/** Spot buy fees come out of the coin received; sell a hair less than was bought. */
export const SPOT_FEE_BUFFER = 0.001
const GRID_SLIPPAGE = 0.005

export function gridLevels(lower: number, upper: number, grids: number): number[] {
  const step = (upper - lower) / grids
  return Array.from({ length: grids + 1 }, (_, i) => +(lower + step * i).toPrecision(10))
}

/** Money behind each grid order: the investment (times leverage on perps) spread over the gaps. */
export const perOrderUsd = (c: GridConfig) => (c.investmentUsd * (c.kind === "perp" ? c.leverage : 1)) / c.grids

/**
 * Opening layout at price `mid`: buys on levels below it, sells on levels
 * above it (sized as if bought one level lower), none on the level nearest
 * the price. `preBuy` is the coin to buy at market so the sells are covered.
 */
export function initialPlan(levels: number[], mid: number, usd: number, kind: MarketKind) {
  const buys: { level: number; price: number; size: number }[] = []
  const sells: { level: number; price: number; size: number }[] = []
  const nearest = levels.reduce((b, l, i) => (Math.abs(l - mid) < Math.abs(levels[b] - mid) ? i : b), 0)
  levels.forEach((price, level) => {
    if (level === nearest) return
    if (price < mid) buys.push({ level, price, size: usd / price })
    else if (level > 0) sells.push({ level, price, size: (usd / levels[level - 1]) * (kind === "spot" ? 1 - SPOT_FEE_BUFFER : 1) })
  })
  const preBuy = sells.reduce((a, s) => a + s.size, 0) / (kind === "spot" ? 1 - SPOT_FEE_BUFFER : 1)
  return { buys, sells, preBuy }
}

/** What replaces a filled grid order: a sell one level up, or a buy one level down. */
export function counterOrder(slot: GridSlot, levels: number[], usd: number, kind: MarketKind): Omit<GridSlot, "oid" | "placedAt"> | undefined {
  if (slot.side === "buy") {
    if (slot.level + 1 >= levels.length) return undefined
    return { level: slot.level + 1, side: "sell", size: slot.size * (kind === "spot" ? 1 - SPOT_FEE_BUFFER : 1) }
  }
  if (slot.level - 1 < 0) return undefined
  const price = levels[slot.level - 1]
  return { level: slot.level - 1, side: "buy", size: usd / price }
}

/** Validate a new bot against the grant it will run under. Error string or clean config. */
export function parseBot(b: any, signer: SignerRecord | undefined, userId: string): string | Pick<TradingBot, "signerRef" | "config"> {
  const num = (v: unknown, min: number, max = Infinity) => typeof v === "number" && Number.isFinite(v) && v >= min && v <= max
  if (!signer || signer.userId !== userId || signer.status !== "active") return "signerRef is not an active delegation of yours"
  const g = signer.grant
  const inGrant = (kind: MarketKind, symbol: string) => g.kinds.includes(kind) && (!g.symbols.length || g.symbols.includes(symbol))
  if (b?.type === "dca") {
    if (typeof b.symbol !== "string" || !b.symbol) return "symbol required"
    if (!inGrant("spot", b.symbol)) return `${b.symbol} spot is outside the signed grant`
    if (!num(b.amountUsd, MIN_ORDER_USD, g.maxOrderUsd)) return `amountUsd must be ${MIN_ORDER_USD}–${g.maxOrderUsd}`
    if (!num(b.intervalHours, 1, 24 * 31)) return "intervalHours must be 1–744"
    if (b.maxRuns !== undefined && !num(b.maxRuns, 1, 10_000)) return "maxRuns must be at least 1"
    if (b.maxPrice !== undefined && !num(b.maxPrice, 1e-12)) return "maxPrice must be positive"
    const config: DcaConfig = { type: "dca", symbol: b.symbol, amountUsd: b.amountUsd, intervalHours: b.intervalHours, maxRuns: b.maxRuns, maxPrice: b.maxPrice, maxSlippageBps: num(b.maxSlippageBps, 5, 300) ? b.maxSlippageBps : 50 }
    return { signerRef: signer.ref, config }
  }
  if (b?.type === "grid") {
    const kind: MarketKind = b.kind === "perp" ? "perp" : "spot"
    if (typeof b.symbol !== "string" || !b.symbol) return "symbol required"
    if (!inGrant(kind, b.symbol)) return `${b.symbol} ${kind} is outside the signed grant`
    if (!num(b.lower, 1e-12) || !num(b.upper, b.lower * 1.001)) return "upper must be above lower"
    if (!num(b.grids, 2, 100) || !Number.isInteger(b.grids)) return "grids must be a whole number 2–100"
    const leverage = kind === "perp" ? (num(b.leverage, 1, g.maxLeverage) ? Math.floor(b.leverage) : 0) : 1
    if (!leverage) return `leverage must be 1–${g.maxLeverage}`
    if (!num(b.investmentUsd, MIN_ORDER_USD, g.maxTotalUsd)) return `investmentUsd must fit the signed total of ${g.maxTotalUsd}`
    const config: GridConfig = { type: "grid", kind, symbol: b.symbol, lower: b.lower, upper: b.upper, grids: b.grids, investmentUsd: b.investmentUsd, leverage, stopBelow: num(b.stopBelow, 1e-12) && b.stopBelow < b.lower ? b.stopBelow : undefined, closeOnStop: b.closeOnStop !== false }
    const per = perOrderUsd(config)
    if (per < MIN_ORDER_USD) return `each grid order would be $${per.toFixed(2)}; use fewer grids or more money (minimum $${MIN_ORDER_USD})`
    if (per > g.maxOrderUsd) return "each grid order exceeds the signed max order"
    return { signerRef: signer.ref, config }
  }
  return "type must be dca or grid"
}

export class BotEngine {
  private store: Store
  private delegations: DelegationService
  private signers: SignerProvider
  private venue: BotVenue
  private now: () => number

  constructor(store: Store, delegations: DelegationService, signers: SignerProvider, venue: BotVenue, now: () => number = Date.now) {
    this.store = store; this.delegations = delegations; this.signers = signers; this.venue = venue; this.now = now
  }

  async runAll() {
    for (const bot of await this.store.workingBots()) {
      try { await this.runOne(bot) } catch (err) {
        await this.store.saveBot({ ...bot, lastRunAt: this.now(), lastNote: err instanceof Error ? err.message.slice(0, 200) : "error" })
      }
    }
  }

  async runOne(input: TradingBot) {
    const bot = structuredClone(input)
    const rec = await this.store.getSigner(bot.signerRef)
    const phase = rec ? this.delegations.phase(rec) : "closed"
    if (phase !== "live" && bot.status !== "stopping" && bot.status !== "stopped") { bot.status = "stopping"; bot.stopReason = phase === "closed" ? "Permission ended" : "Permission revoked or expired" }
    if (phase === "closed") {
      // Nothing may be signed any more; whatever rests stays with the user to cancel.
      bot.status = "stopped"; bot.lastRunAt = this.now()
      await this.store.saveBot(bot); return bot
    }
    const signer = await this.signers.get(bot.signerRef, { closeOnly: phase !== "live" || bot.status === "stopping" })
    if (bot.config.type === "dca") await this.runDca(bot, bot.config, signer)
    else await this.runGrid(bot, bot.config, signer, rec!)
    bot.lastRunAt = this.now()
    await this.store.saveBot(bot)
    return bot
  }

  private async record(bot: TradingBot, o: Omit<BotOrder, "id" | "botId" | "userId" | "ts">) {
    await this.store.saveBotOrder({ ...o, id: randomUUID(), botId: bot.id, userId: bot.userId, ts: this.now() })
  }

  /* ——— DCA ——— */
  private async runDca(bot: TradingBot, c: DcaConfig, signer: TradeSigner) {
    if (bot.status === "stopping") { bot.status = "stopped"; return }
    if (bot.status === "starting") { bot.status = "running"; bot.runs = 0; bot.spentUsd = 0; bot.boughtQty = 0; bot.nextRunAt = this.now() }
    const now = this.now()
    if ((bot.nextRunAt ?? 0) > now) return
    const step = c.intervalHours * 3_600_000
    // Never try to catch up on missed buys: one buy, then the next on schedule.
    const schedule = () => { bot.nextRunAt = Math.max((bot.nextRunAt ?? now) + step, now + step * 0.5) }
    if (c.maxRuns && (bot.runs ?? 0) >= c.maxRuns) { bot.status = "stopped"; bot.stopReason = "Finished all buys"; return }
    const mid = await this.venue.mid("spot", c.symbol)
    if (!mid) { bot.lastNote = "No price right now"; return }
    if (c.maxPrice && mid > c.maxPrice) {
      await this.record(bot, { kind: "spot", symbol: c.symbol, side: "buy", action: "skip", status: "skipped", reason: `price ${mid} above your limit ${c.maxPrice}`, size: 0, price: mid })
      bot.lastNote = "Skipped: price above your limit"; schedule(); return
    }
    const auth = await this.delegations.authorize(bot.signerRef, { venue: this.venue.id, kind: "spot", symbol: c.symbol, notionalUsd: c.amountUsd, reduceOnly: false })
    if (!auth.ok) {
      await this.record(bot, { kind: "spot", symbol: c.symbol, side: "buy", action: "skip", status: "skipped", reason: `permission: ${auth.reason}`, size: 0, price: mid })
      bot.lastNote = `Skipped: ${auth.reason}`; schedule(); return
    }
    try {
      const fill = await this.venue.placeOrder(signer, { kind: "spot", symbol: c.symbol, side: "buy", size: c.amountUsd / mid, limitPrice: mid * (1 + c.maxSlippageBps / 10_000), reduceOnly: false })
      bot.runs = (bot.runs ?? 0) + 1
      bot.spentUsd = (bot.spentUsd ?? 0) + fill.filledSize * fill.avgPrice
      bot.boughtQty = (bot.boughtQty ?? 0) + fill.filledSize
      bot.lastNote = undefined
      await this.record(bot, { kind: "spot", symbol: c.symbol, side: "buy", action: "buy", status: "filled", size: fill.filledSize, price: fill.avgPrice })
      if (c.maxRuns && bot.runs >= c.maxRuns) { bot.status = "stopped"; bot.stopReason = "Finished all buys" }
    } catch (err) {
      await auth.release().catch(() => {})
      await this.record(bot, { kind: "spot", symbol: c.symbol, side: "buy", action: "buy", status: "failed", reason: err instanceof Error ? err.message : String(err), size: c.amountUsd / mid, price: mid })
      bot.lastNote = "Last buy failed; trying again next time"
    }
    schedule()
  }

  /* ——— grid ——— */
  private async place(bot: TradingBot, c: GridConfig, signer: TradeSigner, o: { level: number; side: Side; size: number }): Promise<GridSlot | undefined> {
    const price = bot.levels![o.level]
    // Grid sells only ever sell what the grid bought, so they count as closes.
    const closes = o.side === "sell"
    const auth = await this.delegations.authorize(bot.signerRef, { venue: this.venue.id, kind: c.kind, symbol: c.symbol, notionalUsd: o.size * price, reduceOnly: closes })
    if (!auth.ok) {
      await this.record(bot, { kind: c.kind, symbol: c.symbol, side: o.side, action: "place", status: "skipped", reason: `permission: ${auth.reason}`, size: o.size, price, level: o.level })
      return undefined
    }
    try {
      const r = await this.venue.placeResting(signer, { kind: c.kind, symbol: c.symbol, side: o.side, size: o.size, price, reduceOnly: c.kind === "perp" && closes })
      await this.record(bot, { kind: c.kind, symbol: c.symbol, side: o.side, action: "place", status: r.filled ? "filled" : "resting", size: o.size, price, level: o.level })
      return { level: o.level, side: o.side, size: o.size, oid: r.oid, placedAt: this.now() }
    } catch (err) {
      await auth.release().catch(() => {})
      await this.record(bot, { kind: c.kind, symbol: c.symbol, side: o.side, action: "place", status: "failed", reason: err instanceof Error ? err.message : String(err), size: o.size, price, level: o.level })
      return undefined
    }
  }

  private async runGrid(bot: TradingBot, c: GridConfig, signer: TradeSigner, rec: SignerRecord) {
    const usd = perOrderUsd(c)
    if (bot.status === "stopping") return this.stopGrid(bot, c, signer)
    const mid = await this.venue.mid(c.kind, c.symbol)
    if (!mid) { bot.lastNote = "No price right now"; return }

    if (bot.status === "starting") {
      if (mid <= c.lower || mid >= c.upper) { bot.status = "stopped"; bot.stopReason = `Price ${mid} is outside the grid range`; return }
      bot.levels = gridLevels(c.lower, c.upper, c.grids)
      bot.slots = []; bot.heldQty = 0; bot.roundTrips = 0; bot.gridProfitUsd = 0; bot.fillCursor = this.now()
      if (c.kind === "perp") await this.venue.updateLeverage(signer, c.symbol, c.leverage, false)
      const plan = initialPlan(bot.levels, mid, usd, c.kind)
      if (plan.preBuy > 0) {
        const auth = await this.delegations.authorize(bot.signerRef, { venue: this.venue.id, kind: c.kind, symbol: c.symbol, notionalUsd: plan.preBuy * mid, reduceOnly: false })
        if (!auth.ok) { bot.status = "stopped"; bot.stopReason = `Couldn't start: ${auth.reason}`; return }
        try {
          const fill = await this.venue.placeOrder(signer, { kind: c.kind, symbol: c.symbol, side: "buy", size: plan.preBuy, limitPrice: mid * (1 + GRID_SLIPPAGE), reduceOnly: false })
          bot.heldQty = fill.filledSize
          await this.record(bot, { kind: c.kind, symbol: c.symbol, side: "buy", action: "buy", status: "filled", reason: "coin for the sell orders", size: fill.filledSize, price: fill.avgPrice })
        } catch (err) {
          await auth.release().catch(() => {})
          bot.status = "stopped"; bot.stopReason = `Couldn't buy the coin to start: ${err instanceof Error ? err.message : err}`; return
        }
      }
      for (const o of [...plan.buys.map((x) => ({ ...x, side: "buy" as const })), ...plan.sells.map((x) => ({ ...x, side: "sell" as const }))]) {
        const slot = await this.place(bot, c, signer, o)
        if (slot) bot.slots.push(slot)
      }
      bot.status = "running"; bot.lastNote = `Grid placed: ${bot.slots.length} orders`
      return
    }

    if (c.stopBelow && mid < c.stopBelow) { bot.status = "stopping"; bot.stopReason = `Price fell below your stop at ${c.stopBelow}`; return this.stopGrid(bot, c, signer) }

    const coin = await this.venue.coinOf(c.kind, c.symbol)
    const [open, fills] = await Promise.all([this.venue.openOrders(rec.masterAddress), this.venue.fillsSince(rec.masterAddress, bot.fillCursor ?? 0)])
    const openIds = new Set(open.filter((o) => o.coin === coin).map((o) => o.oid))
    const filledBy = new Map<number, { size: number; value: number }>()
    for (const f of fills.filter((f) => f.coin === coin)) {
      const x = filledBy.get(f.oid) ?? { size: 0, value: 0 }
      x.size += f.size; x.value += f.size * f.price
      filledBy.set(f.oid, x)
      bot.fillCursor = Math.max(bot.fillCursor ?? 0, f.time + 1)
    }
    const keep: GridSlot[] = []
    for (const slot of bot.slots ?? []) {
      if (openIds.has(slot.oid)) { keep.push(slot); continue }
      const f = filledBy.get(slot.oid)
      if (f && f.size >= slot.size * 0.99) {
        const px = f.value / f.size
        await this.record(bot, { kind: c.kind, symbol: c.symbol, side: slot.side, action: "fill", status: "filled", size: f.size, price: px, level: slot.level })
        if (slot.side === "buy") bot.heldQty = (bot.heldQty ?? 0) + f.size
        else {
          bot.heldQty = Math.max(0, (bot.heldQty ?? 0) - f.size)
          bot.roundTrips = (bot.roundTrips ?? 0) + 1
          bot.gridProfitUsd = (bot.gridProfitUsd ?? 0) + (px - bot.levels![slot.level - 1]) * f.size
        }
        const next = counterOrder(slot, bot.levels!, usd, c.kind)
        if (next) { const s = await this.place(bot, c, signer, next); if (s) keep.push(s) }
      } else {
        // Gone without filling: cancelled by hand or by the venue. Put it back so the grid stays whole.
        await this.record(bot, { kind: c.kind, symbol: c.symbol, side: slot.side, action: "cancel", status: "cancelled", reason: "order disappeared; placing it again", size: slot.size, price: bot.levels![slot.level], level: slot.level })
        const s = await this.place(bot, c, signer, slot)
        if (s) keep.push(s)
      }
    }
    bot.slots = keep
    bot.lastNote = undefined
  }

  private async stopGrid(bot: TradingBot, c: GridConfig, signer: TradeSigner) {
    for (const slot of bot.slots ?? []) {
      try {
        await this.venue.cancel(signer, c.kind, c.symbol, slot.oid)
        await this.record(bot, { kind: c.kind, symbol: c.symbol, side: slot.side, action: "cancel", status: "cancelled", reason: "grid stopped", size: slot.size, price: bot.levels?.[slot.level] ?? 0, level: slot.level })
      } catch (err) {
        await this.record(bot, { kind: c.kind, symbol: c.symbol, side: slot.side, action: "cancel", status: "failed", reason: err instanceof Error ? err.message : String(err), size: slot.size, price: bot.levels?.[slot.level] ?? 0, level: slot.level })
      }
    }
    bot.slots = []
    const held = (bot.heldQty ?? 0) * (c.kind === "spot" ? 1 - SPOT_FEE_BUFFER : 1)
    if (c.closeOnStop && held > 0) {
      const mid = await this.venue.mid(c.kind, c.symbol)
      if (mid) {
        const auth = await this.delegations.authorize(bot.signerRef, { venue: this.venue.id, kind: c.kind, symbol: c.symbol, notionalUsd: held * mid, reduceOnly: true })
        if (auth.ok) {
          try {
            const fill = await this.venue.placeOrder(signer, { kind: c.kind, symbol: c.symbol, side: "sell", size: held, limitPrice: mid * (1 - GRID_SLIPPAGE), reduceOnly: c.kind === "perp" })
            bot.heldQty = Math.max(0, (bot.heldQty ?? 0) - fill.filledSize)
            await this.record(bot, { kind: c.kind, symbol: c.symbol, side: "sell", action: "close", status: "filled", size: fill.filledSize, price: fill.avgPrice })
          } catch (err) {
            await auth.release().catch(() => {})
            await this.record(bot, { kind: c.kind, symbol: c.symbol, side: "sell", action: "close", status: "failed", reason: err instanceof Error ? err.message : String(err), size: held, price: mid })
          }
        }
      }
    }
    bot.status = "stopped"
    bot.stopReason ??= "Stopped by you"
  }
}
