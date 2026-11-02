import { MongoClient, type Collection, type Db } from "mongodb"
import type { Store } from "./store.ts"
import type { CopyOrder, Leader, Position, SignerRecord, Subscription } from "./types.ts"

const strip = <T = any>(d: any): T | undefined => { if (!d) return undefined; const { _id, ...rest } = d as any; return rest as T }

export class MongoStore implements Store {
  private db: Db
  private subs: Collection<any>
  private positions: Collection<any>
  private orders: Collection<any>
  private claims: Collection<{ _id: string; at: number }>
  private leaders: Collection<any>
  private signers: Collection<any>
  private usage: Collection<any>

  private constructor(db: Db) {
    this.db = db
    this.subs = db.collection("subscriptions")
    this.positions = db.collection("positions")
    this.orders = db.collection("copy_orders")
    this.claims = db.collection("claims")
    this.leaders = db.collection("leaders")
    this.signers = db.collection("signers")
    this.usage = db.collection("delegation_usage")
  }

  static async connect(url: string, dbName = "copy_trading") {
    const client = await new MongoClient(url).connect()
    const store = new MongoStore(client.db(dbName))
    await store.ensureIndexes()
    return store
  }

  async ensureIndexes() {
    await Promise.all([
      this.subs.createIndex({ userId: 1 }),
      this.subs.createIndex({ leaderId: 1, status: 1 }),
      this.orders.createIndex({ userId: 1, ts: -1 }),
      this.positions.createIndex({ subId: 1 }),
    ])
  }

  async saveSubscription(s: Subscription) { await this.subs.replaceOne({ _id: s.id }, { ...s, _id: s.id }, { upsert: true }) }
  async getSubscription(id: string) { return strip(await this.subs.findOne({ _id: id })) }
  async listSubscriptions(userId: string) { return (await this.subs.find({ userId }).toArray()).map((d) => strip(d)!) }
  async activeForLeader(leaderId: string) { return (await this.subs.find({ leaderId, status: "active" }).toArray()).map((d) => strip(d)!) }

  private pid = (id: string, v: string, k: string, s: string) => `${id}|${v}|${k}|${s}`
  async getPosition(id: string, v: string, k: string, s: string) {
    const d = await this.positions.findOne({ _id: this.pid(id, v, k, s) })
    return d ? ({ venue: d.venue, kind: d.kind, symbol: d.symbol, size: d.size, notionalUsd: d.notionalUsd } as Position) : undefined
  }
  async positionsFor(subId: string) {
    return (await this.positions.find({ subId }).toArray()).map((d) => ({ venue: d.venue, kind: d.kind, symbol: d.symbol, size: d.size, notionalUsd: d.notionalUsd }) as Position)
  }
  async savePosition(subId: string, p: Position) { await this.positions.replaceOne({ _id: this.pid(subId, p.venue, p.kind, p.symbol) }, { ...p, subId, _id: this.pid(subId, p.venue, p.kind, p.symbol) }, { upsert: true }) }

  async saveOrder(o: CopyOrder) { await this.orders.insertOne({ ...o, _id: o.id } as any) }
  async listOrders(userId: string) { return (await this.orders.find({ userId }).sort({ ts: -1 }).limit(500).toArray()).map((d) => strip(d)!) }

  async claim(key: string) {
    try { await this.claims.insertOne({ _id: key, at: Date.now() }); return true }
    catch (e: any) { if (e?.code === 11000) return false; throw e }
  }

  async saveLeader(l: Leader) { const { cursor, ...rest } = l; await this.leaders.updateOne({ _id: l.id }, { $set: { ...rest, ...(cursor === undefined ? {} : { cursor }) } }, { upsert: true }) }
  async getLeader(id: string) { return strip(await this.leaders.findOne({ _id: id })) }
  async activeLeaders() { return (await this.leaders.find({ active: true }).toArray()).map((d) => strip(d)!) }
  async setLeaderCursor(id: string, cursor: number) { await this.leaders.updateOne({ _id: id }, { $set: { cursor } }) }

  async saveSigner(r: SignerRecord) { await this.signers.replaceOne({ _id: r.ref }, { ...r, _id: r.ref }, { upsert: true }) }
  async getSigner(ref: string) { return strip(await this.signers.findOne({ _id: ref })) }

  async listSigners(userId: string) { return (await this.signers.find({ userId }).toArray()).map((d) => strip(d)!) }
  async addDailyNotional(ref: string, day: string, usd: number) {
    const d = await this.usage.findOneAndUpdate({ _id: `${ref}|${day}` }, { $inc: { usd } }, { upsert: true, returnDocument: "after" })
    return d!.usd as number
  }

  async close() { await this.db.client.close() }
}
