import { randomUUID } from "node:crypto"
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts"
import { encryptKey } from "./venues/agent-signer.ts"
import type { Store } from "./store.ts"
import type { SignerRecord } from "./types.ts"

export interface RegistryOptions { apiUrl?: string; fetch?: typeof fetch; now?: () => number }

/**
 * Creates trade-only agent keys. The key is born here, encrypted immediately and
 * never returned. The user's master wallet approves the public address on
 * Hyperliquid (approveAgent), and `confirm` only activates the signer after
 * Hyperliquid itself lists that agent under the user's account.
 */
export class SignerRegistry {
  private store: Store
  private masterKey: Buffer
  private apiUrl: string
  private fetchFn: typeof fetch
  private now: () => number

  constructor(store: Store, masterKey: Buffer, opts: RegistryOptions = {}) {
    this.store = store
    this.masterKey = masterKey
    this.apiUrl = opts.apiUrl ?? "https://api.hyperliquid.xyz"
    this.fetchFn = opts.fetch ?? fetch
    this.now = opts.now ?? Date.now
  }

  async prepare(userId: string, masterAddress: string, agentName = "Worldstreet copy trading") {
    if (!/^0x[0-9a-fA-F]{40}$/.test(masterAddress)) throw new Error("invalid master address")
    const key = generatePrivateKey()
    const agentAddress = privateKeyToAccount(key).address
    const rec: SignerRecord = { ref: randomUUID(), userId, venue: "hyperliquid", masterAddress: masterAddress.toLowerCase(), agentAddress, ciphertext: encryptKey(key, this.masterKey), status: "pending", createdAt: this.now() }
    await this.store.saveSigner(rec)
    return { signerRef: rec.ref, agentAddress, agentName }
  }

  async confirm(userId: string, ref: string): Promise<SignerRecord> {
    const rec = await this.store.getSigner(ref)
    if (!rec || rec.userId !== userId) throw new Error("signer not found")
    if (rec.status === "revoked") throw new Error("signer revoked")
    const res = await this.fetchFn(`${this.apiUrl}/info`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ type: "extraAgents", user: rec.masterAddress }) })
    if (!res.ok) throw new Error(`Hyperliquid ${res.status}`)
    const agents: Array<{ address: string }> = await res.json()
    if (!agents.some((a) => a.address.toLowerCase() === rec.agentAddress.toLowerCase())) throw new Error("agent not approved on Hyperliquid yet")
    const active = { ...rec, status: "active" as const }
    await this.store.saveSigner(active)
    return active
  }

  async revoke(userId: string, ref: string) {
    const rec = await this.store.getSigner(ref)
    if (!rec || rec.userId !== userId) throw new Error("signer not found")
    await this.store.saveSigner({ ...rec, status: "revoked" })
  }
}
