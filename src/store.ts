import type { CopyOrder, Position, Subscription } from "./types.ts"

export interface Store {
  saveSubscription(s: Subscription): Promise<void>
  getSubscription(id: string): Promise<Subscription | undefined>
  listSubscriptions(userId: string): Promise<Subscription[]>
  activeForLeader(leaderId: string): Promise<Subscription[]>
  getPosition(subId: string, venue: string, kind: string, symbol: string): Promise<Position | undefined>
  positionsFor(subId: string): Promise<Position[]>
  savePosition(subId: string, p: Position): Promise<void>
  saveOrder(o: CopyOrder): Promise<void>
  listOrders(userId: string): Promise<CopyOrder[]>
  /** Atomically claim an idempotency key; false if already claimed. */
  claim(key: string): Promise<boolean>
}

export class MemoryStore implements Store {
  private subs = new Map<string, Subscription>()
  private positions = new Map<string, Position>()
  private orders: CopyOrder[] = []
  private claims = new Set<string>()
  private pk = (id: string, v: string, k: string, s: string) => `${id}|${v}|${k}|${s}`

  async saveSubscription(s: Subscription) { this.subs.set(s.id, s) }
  async getSubscription(id: string) { return this.subs.get(id) }
  async listSubscriptions(userId: string) { return [...this.subs.values()].filter((s) => s.userId === userId) }
  async activeForLeader(leaderId: string) { return [...this.subs.values()].filter((s) => s.leaderId === leaderId && s.status === "active") }
  async getPosition(id: string, v: string, k: string, s: string) { return this.positions.get(this.pk(id, v, k, s)) }
  async positionsFor(id: string) { return [...this.positions.entries()].filter(([k]) => k.startsWith(`${id}|`)).map(([, p]) => p) }
  async savePosition(id: string, p: Position) { this.positions.set(this.pk(id, p.venue, p.kind, p.symbol), p) }
  async saveOrder(o: CopyOrder) { this.orders.push(o) }
  async listOrders(userId: string) { return this.orders.filter((o) => o.userId === userId) }
  async claim(key: string) { if (this.claims.has(key)) return false; this.claims.add(key); return true }
}
