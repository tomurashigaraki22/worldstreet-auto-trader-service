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
}
