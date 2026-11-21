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
const ingestor = new HyperliquidFillIngestor(store, engine)
ingestor.start(Number(process.env.POLL_INTERVAL_MS ?? 2000))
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
createServer(createHandler(store, engine, delegations, token, carry)).listen(Number(process.env.PORT ?? 4300))
