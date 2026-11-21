import type { VenueAttachment } from "../delegation.ts"

/** Hyperliquid agent wallets cannot withdraw or transfer; the venue lists the ones a user approved. */
export class HyperliquidAttachment implements VenueAttachment {
  venue = "hyperliquid"
  private apiUrl: string
  private fetchFn: typeof fetch

  constructor(opts: { apiUrl?: string; fetch?: typeof fetch } = {}) {
    this.apiUrl = opts.apiUrl ?? "https://api.hyperliquid.xyz"
    this.fetchFn = opts.fetch ?? fetch
  }

  async verify(delegator: string, delegate: string): Promise<boolean> {
    const res = await this.fetchFn(`${this.apiUrl}/info`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ type: "extraAgents", user: delegator }) })
    if (!res.ok) throw new Error(`Hyperliquid ${res.status}`)
    const agents: Array<{ address: string }> = await res.json()
    return agents.some((a) => a.address.toLowerCase() === delegate.toLowerCase())
  }

  /** Relay a user-signed approveAgent, after checking it approves exactly our key under exactly our name, on mainnet. */
  async submitApproval(signed: unknown, expected: { delegate: string; agentName: string }): Promise<void> {
    const b = signed as { action?: any; nonce?: unknown; signature?: unknown }
    const a = b?.action
    if (!a || a.type !== "approveAgent" || a.hyperliquidChain !== "Mainnet") throw new Error("not a mainnet agent approval")
    if (typeof a.agentAddress !== "string" || a.agentAddress.toLowerCase() !== expected.delegate.toLowerCase()) throw new Error("approval is for a different key")
    if (a.agentName !== expected.agentName) throw new Error("approval has the wrong name")
    if (typeof b.nonce !== "number" || b.nonce !== a.nonce) throw new Error("approval nonce mismatch")
    const sig = b.signature as { r?: unknown; s?: unknown; v?: unknown } | undefined
    if (!sig || typeof sig.r !== "string" || typeof sig.s !== "string" || typeof sig.v !== "number") throw new Error("approval signature missing")
    const res = await this.fetchFn(`${this.apiUrl}/exchange`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: a, nonce: b.nonce, signature: { r: sig.r, s: sig.s, v: sig.v } }) })
    if (!res.ok) throw new Error(`Hyperliquid ${res.status}`)
    const out = await res.json()
    if (out?.status !== "ok") throw new Error(typeof out?.response === "string" ? out.response : "the venue rejected the approval")
  }
}
