import { randomUUID } from "node:crypto"
import { isCloseTrade, planCopy } from "./sizing.ts"
import type { SignerProvider } from "./signer.ts"
import type { Authorizer } from "./delegation.ts"
import type { Store } from "./store.ts"
import type { VenueAdapter } from "./venues/types.ts"
import type { CopyOrder, LeaderEvent, Subscription } from "./types.ts"

export class CopyEngine {
  private adapters = new Map<string, VenueAdapter>()

  private store: Store
  private signers: SignerProvider
  private authorizer: Authorizer
  private now: () => number

  constructor(store: Store, signers: SignerProvider, adapters: VenueAdapter[], authorizer: Authorizer, now: () => number = Date.now) {
    this.authorizer = authorizer
    this.store = store
    this.signers = signers
    this.now = now
    for (const a of adapters) this.adapters.set(a.id, a)
  }

  /** Fan one leader trade out to every active follower. One follower's failure never blocks another. */
  async handleLeaderEvent(e: LeaderEvent): Promise<CopyOrder[]> {
    const subs = await this.store.activeForLeader(e.leaderId)
    const results = await Promise.allSettled(subs.map((s) => this.copyFor(s, e)))
    return results.flatMap((r) => (r.status === "fulfilled" && r.value ? [r.value] : []))
  }

  private async copyFor(sub: Subscription, e: LeaderEvent): Promise<CopyOrder | undefined> {
    if (!sub.venues.includes(e.venue) || !sub.kinds.includes(e.kind)) return undefined
    if (sub.symbols?.length && !sub.symbols.includes(e.symbol)) return undefined
    if (!(await this.store.claim(`${e.id}:${sub.id}`))) return undefined

    const base = { id: randomUUID(), subscriptionId: sub.id, userId: sub.userId, eventId: e.id, venue: e.venue, kind: e.kind, symbol: e.symbol, side: e.side, ts: this.now() }
    const record = async (o: Omit<CopyOrder, keyof typeof base>) => { const full = { ...base, ...o }; await this.store.saveOrder(full); return full }

    const adapter = this.adapters.get(e.venue)
    if (!adapter) return record({ status: "skipped", reason: "venue not supported", size: 0, price: e.price })

    const position = await this.store.getPosition(sub.id, e.venue, e.kind, e.symbol)
    const used = (await this.store.positionsFor(sub.id)).reduce((n, p) => n + p.notionalUsd, 0)
    const plan = planCopy(sub, e, position, used)
    if (!plan.ok) return record({ status: "skipped", reason: plan.reason, size: 0, price: e.price })

    // Slippage bound is always on the worse side of the leader's price.
    const slip = sub.maxSlippageBps / 10_000
    const limitPrice = e.side === "buy" ? e.price * (1 + slip) : e.price * (1 - slip)
    const auth = await this.authorizer.authorize(sub.signerRef, { venue: e.venue, kind: e.kind, symbol: e.symbol, notionalUsd: plan.size * e.price, reduceOnly: plan.isClose })
    if (!auth.ok) return record({ status: "skipped", reason: `delegation: ${auth.reason}`, size: 0, price: e.price })
    try {
      const signer = await this.signers.get(sub.signerRef)
      const fill = await adapter.placeOrder(signer, { kind: e.kind, symbol: e.symbol, side: e.side, size: plan.size, limitPrice, reduceOnly: isCloseTrade(e) })
      await this.applyFill(sub, e, fill.filledSize, fill.avgPrice, plan.isClose)
      return record({ status: "filled", size: fill.filledSize, price: fill.avgPrice })
    } catch (err) {
      await auth.release().catch(() => {})
      return record({ status: "failed", reason: err instanceof Error ? err.message : String(err), size: plan.size, price: e.price })
    }
  }

  private async applyFill(sub: Subscription, e: LeaderEvent, size: number, price: number, isClose: boolean) {
    const prev = await this.store.getPosition(sub.id, e.venue, e.kind, e.symbol)
    const oldSize = prev?.size ?? 0
    const delta = e.side === "buy" ? size : -size
    const newSize = oldSize + delta
    const notionalUsd = isClose && oldSize !== 0 ? (prev!.notionalUsd * Math.abs(newSize)) / Math.abs(oldSize) : (prev?.notionalUsd ?? 0) + size * price
    await this.store.savePosition(sub.id, { venue: e.venue, kind: e.kind, symbol: e.symbol, size: Math.abs(newSize) < 1e-12 ? 0 : newSize, notionalUsd: Math.abs(newSize) < 1e-12 ? 0 : notionalUsd })
  }
}
