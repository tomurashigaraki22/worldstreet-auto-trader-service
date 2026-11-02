import { createServer } from "node:http"
import { createHandler } from "./api.ts"
import { CopyEngine } from "./engine.ts"
import { MemoryStore } from "./store.ts"
import { HyperliquidAdapter } from "./venues/hyperliquid.ts"
import { HyperliquidAgentSigners } from "./venues/agent-signer.ts"

const token = process.env.SERVICE_TOKEN
const master = process.env.SIGNER_MASTER_KEY_HEX
if (!token || !master || master.length !== 64) throw new Error("SERVICE_TOKEN and 64-hex SIGNER_MASTER_KEY_HEX are required")

// TODO(production): replace MemoryStore with Mongo and the ciphertext lookup with the signer table.
const store = new MemoryStore()
const signers = new HyperliquidAgentSigners(async () => undefined, Buffer.from(master, "hex"))
const engine = new CopyEngine(store, signers, [new HyperliquidAdapter()])
createServer(createHandler(store, engine, token)).listen(Number(process.env.PORT ?? 4300))
