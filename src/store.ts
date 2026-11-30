import type { BotOrder, CarryBot, CarryOrder, CopyOrder, Leader, Position, SignerRecord, Subscription, TradingBot } from "./types.ts"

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
  saveLeader(l: Leader): Promise<void>
  getLeader(id: string): Promise<Leader | undefined>
  activeLeaders(): Promise<Leader[]>
  setLeaderCursor(id: string, cursor: number): Promise<void>
  saveSigner(r: SignerRecord): Promise<void>
  getSigner(ref: string): Promise<SignerRecord | undefined>
  listSigners(userId: string): Promise<SignerRecord[]>
  /** Atomically add to a delegation's notional for a UTC day; returns the new total. */
  addDailyNotional(ref: string, day: string, usd: number): Promise<number>
  /** Atomically add to what a delegation holds open (never below zero); returns the new total. */
  addOpenNotional(ref: string, usd: number): Promise<number>
  saveCarryBot(b: CarryBot): Promise<void>
  getCarryBot(id: string): Promise<CarryBot | undefined>
  listCarryBots(userId: string): Promise<CarryBot[]>
  /** Bots the strategy loop still has to act on: running or winding down. */
  workingCarryBots(): Promise<CarryBot[]>
  saveCarryOrder(o: CarryOrder): Promise<void>
  listCarryOrders(botId: string): Promise<CarryOrder[]>
  saveBot(b: TradingBot): Promise<void>
  getBot(id: string): Promise<TradingBot | undefined>
  listBots(userId: string): Promise<TradingBot[]>
  /** Bots the loop still acts on: anything not stopped. */
  workingBots(): Promise<TradingBot[]>
  saveBotOrder(o: BotOrder): Promise<void>
  /** Newest first. */
  listBotOrders(botId: string, limit?: number): Promise<BotOrder[]>
  /** Copy subscribers per leader, for the leader board. */
  followerCounts(): Promise<Record<string, number>>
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
  private leaders = new Map<string, Leader>()
  private signers = new Map<string, SignerRecord>()
  async saveLeader(l: Leader) { this.leaders.set(l.id, { ...this.leaders.get(l.id), ...l }) }
  async getLeader(id: string) { return this.leaders.get(id) }
  async activeLeaders() { return [...this.leaders.values()].filter((l) => l.active) }
  async setLeaderCursor(id: string, cursor: number) { const l = this.leaders.get(id); if (l) l.cursor = cursor }
  async saveSigner(r: SignerRecord) { this.signers.set(r.ref, r) }
  async getSigner(ref: string) { return this.signers.get(ref) }
  private usage = new Map<string, number>()
  async listSigners(userId: string) { return [...this.signers.values()].filter((r) => r.userId === userId) }
  async addDailyNotional(ref: string, day: string, usd: number) { const k = `${ref}|${day}`; const n = (this.usage.get(k) ?? 0) + usd; this.usage.set(k, n); return n }
  private open = new Map<string, number>()
  async addOpenNotional(ref: string, usd: number) { const n = Math.max(0, (this.open.get(ref) ?? 0) + usd); this.open.set(ref, n); return n }
  private carry = new Map<string, CarryBot>()
  private carryOrders: CarryOrder[] = []
  async saveCarryBot(b: CarryBot) { this.carry.set(b.id, b) }
  async getCarryBot(id: string) { return this.carry.get(id) }
  async listCarryBots(userId: string) { return [...this.carry.values()].filter((b) => b.userId === userId) }
  async workingCarryBots() { return [...this.carry.values()].filter((b) => b.status !== "stopped") }
  async saveCarryOrder(o: CarryOrder) { this.carryOrders.push(o) }
  async listCarryOrders(botId: string) { return this.carryOrders.filter((o) => o.botId === botId).sort((a, b) => b.ts - a.ts) }
  async claim(key: string) { if (this.claims.has(key)) return false; this.claims.add(key); return true }
  private bots = new Map<string, TradingBot>()
  private botOrders: BotOrder[] = []
  async saveBot(b: TradingBot) { this.bots.set(b.id, structuredClone(b)) }
  async getBot(id: string) { const b = this.bots.get(id); return b && structuredClone(b) }
  async listBots(userId: string) { return [...this.bots.values()].filter((b) => b.userId === userId).map((b) => structuredClone(b)) }
  async workingBots() { return [...this.bots.values()].filter((b) => b.status !== "stopped").map((b) => structuredClone(b)) }
  async saveBotOrder(o: BotOrder) { this.botOrders.push(o) }
  async listBotOrders(botId: string, limit = 100) { return this.botOrders.filter((o) => o.botId === botId).sort((a, b) => b.ts - a.ts).slice(0, limit) }
  async followerCounts() { const out: Record<string, number> = {}; for (const s of this.subs.values()) if (s.status === "active") out[s.leaderId] = (out[s.leaderId] ?? 0) + 1; return out }
}
