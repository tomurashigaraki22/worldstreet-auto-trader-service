import { createServer } from "node:http"
import { createHandler } from "./api.ts"
import { CopyEngine } from "./engine.ts"
import { DelegationService } from "./delegation.ts"
import { HyperliquidAttachment } from "./venues/hyperliquid-attach.ts"
import { MemoryStore } from "./store.ts"
import { MongoStore } from "./mongo-store.ts"
import { HyperliquidFillIngestor } from "./ingest/hyperliquid-fills.ts"
import { HyperliquidAdapter } from "./venues/hyperliquid.ts"
import { HyperliquidAgentSigners } from "./venues/agent-signer.ts"
import { CarryEngine } from "./carry.ts"
import { HyperliquidCarryData } from "./venues/hyperliquid-carry-data.ts"
import { BotEngine } from "./bots.ts"
import { HyperliquidLeaderStats } from "./leader-stats.ts"

const token = process.env.SERVICE_TOKEN
const master = process.env.SIGNER_MASTER_KEY_HEX
if (!token || !master || master.length !== 64) throw new Error("SERVICE_TOKEN and 64-hex SIGNER_MASTER_KEY_HEX are required")

const store = process.env.MONGO_URL ? await MongoStore.connect(process.env.MONGO_URL) : new MemoryStore()
if (!process.env.MONGO_URL) console.warn("MONGO_URL unset: using in-memory store, data is lost on restart")
const masterKey = Buffer.from(master, "hex")
const delegations = new DelegationService(store, masterKey, [new HyperliquidAttachment()])
// Key material is reachable only through a live, user-signed grant.
const signers = new HyperliquidAgentSigners((ref, opts) => delegations.ciphertextFor(ref, opts), masterKey)
const hyperliquid = new HyperliquidAdapter()
const engine = new CopyEngine(store, signers, [hyperliquid], delegations)
const carry = new CarryEngine(store, delegations, signers, hyperliquid, new HyperliquidCarryData())
const bots = new BotEngine(store, delegations, signers, hyperliquid)
const stats = new HyperliquidLeaderStats()
const ingestor = new HyperliquidFillIngestor(store, engine)
// Live fills over the websocket; this interval is only the backup sweep.
ingestor.start(Number(process.env.POLL_INTERVAL_MS ?? 60_000))
// The carry loop only trades when switched on; the API still lists markets and bots without it.
if (process.env.CARRY_ENABLED === "1") {
  const every = Number(process.env.CARRY_INTERVAL_MS ?? 300_000)
  let busy = false
  setInterval(async () => {
    if (busy) return
    busy = true
    try { await carry.runAll() } catch (err) { console.error("carry loop", err) } finally { busy = false }
  }, every)
}
// DCA and grid bots: checked every 30s by default (a DCA buy is due at most once per interval).
if (process.env.BOTS_ENABLED === "1") {
  const every = Number(process.env.BOTS_INTERVAL_MS ?? 30_000)
  let busy = false
  setInterval(async () => {
    if (busy) return
    busy = true
    try { await bots.runAll() } catch (err) { console.error("bots loop", err) } finally { busy = false }
  }, every)
}
// Latest perp prices, for the profit on open copied positions.
const marks = () => hyperliquid.allMids()
createServer(createHandler(store, engine, delegations, token, carry, bots, stats, marks)).listen(Number(process.env.PORT ?? 4300))
