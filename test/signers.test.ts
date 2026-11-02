import { describe, expect, it } from "vitest"
import { MemoryStore } from "../src/store.ts"
import { SignerRegistry } from "../src/signer-registry.ts"
import { HyperliquidAgentSigners, decryptKey } from "../src/venues/agent-signer.ts"
import { createHandler } from "../src/api.ts"
import { CopyEngine } from "../src/engine.ts"

const master = Buffer.alloc(32, 7)
const addr = "0x" + "a".repeat(40)

function setup(approved: string[] = []) {
  const store = new MemoryStore()
  const fetchMock = (async () => Response.json(approved.map((address) => ({ address })))) as unknown as typeof fetch
  return { store, registry: new SignerRegistry(store, master, { fetch: fetchMock }) }
}
const provider = (store: MemoryStore) => new HyperliquidAgentSigners(async (r) => { const s = await store.getSigner(r); return s?.status === "active" ? s.ciphertext : undefined }, master)

describe("signer registry", () => {
  it("never exposes the key and stores it encrypted", async () => {
    const { store, registry } = setup()
    const out = await registry.prepare("u1", addr)
    expect(Object.keys(out).sort()).toEqual(["agentAddress", "agentName", "signerRef"])
    const rec = (await store.getSigner(out.signerRef))!
    expect(rec.ciphertext).not.toMatch(/^0x/)
    expect(decryptKey(rec.ciphertext, master)).toMatch(/^0x[0-9a-f]{64}$/)
  })
  it("will not activate until Hyperliquid lists the agent", async () => {
    const { store, registry } = setup()
    const { signerRef } = await registry.prepare("u1", addr)
    await expect(registry.confirm("u1", signerRef)).rejects.toThrow("not approved")
    await expect(provider(store).get(signerRef)).rejects.toThrow("No signer")
  })
  it("activates once approved, and only for its owner", async () => {
    const store = new MemoryStore()
    let approved: string[] = []
    const registry = new SignerRegistry(store, master, { fetch: (async () => Response.json(approved.map((address) => ({ address })))) as unknown as typeof fetch })
    const { signerRef, agentAddress } = await registry.prepare("u1", addr)
    approved = [agentAddress.toLowerCase()]
    await expect(registry.confirm("u2", signerRef)).rejects.toThrow("not found")
    expect((await registry.confirm("u1", signerRef)).status).toBe("active")
    const signer = await provider(store).get(signerRef)
    expect(signer.address).toBe(agentAddress)
    await expect(signer.signTrade({ type: "withdraw3" }, 1)).rejects.toThrow("trade-only")
  })
  it("a revoked signer can no longer be loaded", async () => {
    const store = new MemoryStore()
    const registry = new SignerRegistry(store, master, { fetch: (async () => Response.json([{ address: "x" }])) as unknown as typeof fetch })
    const { signerRef } = await registry.prepare("u1", addr)
    const rec = (await store.getSigner(signerRef))!
    await store.saveSigner({ ...rec, status: "active" })
    await registry.revoke("u1", signerRef)
    await expect(provider(store).get(signerRef)).rejects.toThrow()
  })
})

describe("api guards", () => {
  it("rejects subscribing with someone else's or an inactive signer", async () => {
    const { store, registry } = setup()
    await store.saveLeader({ id: "L", venue: "hyperliquid", address: addr, active: true })
    const { signerRef } = await registry.prepare("u1", addr) // still pending
    const handler = createHandler(store, new CopyEngine(store, { get: async () => { throw new Error() } }, []), registry, "tok")
    const call = async (user: string) => {
      let code = 0, body = ""
      const req: any = { method: "POST", url: "/subscriptions", headers: { authorization: "Bearer tok", "x-user-id": user }, async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify({ leaderId: "L", signerRef, allocationUsd: 100 })) } }
      const res: any = { writeHead: (c: number) => { code = c }, end: (b: string) => { body = b } }
      await handler(req, res)
      return { code, body }
    }
    expect((await call("u1")).code).toBe(400) // pending
    expect((await call("u2")).code).toBe(400) // not theirs
    await store.saveSigner({ ...(await store.getSigner(signerRef))!, status: "active" })
    expect((await call("u1")).code).toBe(201)
    expect((await call("u2")).code).toBe(400)
  })
})
