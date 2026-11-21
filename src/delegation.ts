import { randomUUID } from "node:crypto"
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts"
import { verifyTypedData } from "viem"
import { encryptKey } from "./venues/agent-signer.ts"
import type { Store } from "./store.ts"
import type { GrantTerms, MarketKind, SignerRecord } from "./types.ts"
import { grantSymbol } from "./markets.ts"

/**
 * Trade delegation.
 *
 * The user's wallet signs a Delegation (EIP-712) that names the delegate key we
 * hold, the venue, the market kinds and symbols, and the money limits. The word
 * "trade-only" is part of the signed text. Our service checks that grant before
 * it signs anything with the delegate key (`authorize`), and a venue attachment
 * proves the key is also one the venue itself will not let move funds.
 */
export const DOMAIN = { name: "WorldStreet Trade Delegation", version: "1" } as const

export const TYPES = {
  Delegation: [
    { name: "delegator", type: "address" },
    { name: "delegate", type: "address" },
    { name: "delegationId", type: "string" },
    { name: "venue", type: "string" },
    { name: "scope", type: "string" },
    { name: "kinds", type: "string" },
    { name: "symbols", type: "string" },
    { name: "maxOrderUsd", type: "uint256" },
    { name: "maxLeverage", type: "uint256" },
    { name: "maxDailyNotionalUsd", type: "uint256" },
    { name: "maxTotalUsd", type: "uint256" },
    { name: "windDownHours", type: "uint256" },
    { name: "expiresAt", type: "uint256" },
  ],
  Revocation: [
    { name: "delegator", type: "address" },
    { name: "delegationId", type: "string" },
    { name: "action", type: "string" },
  ],
} as const

/** The only scope that exists. Moving funds is not representable. */
export const SCOPE = "trade-only"
export const MAX_GRANT_DAYS = 90
export const MAX_WIND_DOWN_HOURS = 72

/** Proof that the venue itself treats the delegate as unable to move funds. */
export interface VenueAttachment {
  venue: string
  verify(delegator: string, delegate: string): Promise<boolean>
  /** Forward the user's own signed approval of the delegate to the venue. Checked against `expected` first. */
  submitApproval?(signed: unknown, expected: { delegate: string; agentName: string }): Promise<void>
}

/**
 * The name the venue approval must carry. The suffix makes the venue itself
 * retire the key when the grant's wind-down ends, so even a bug here could not
 * keep it alive.
 */
export function venueAgentName(rec: SignerRecord): string {
  return `vivid valid_until ${(rec.grant.expiresAt + rec.grant.windDownHours * 3600) * 1000}`
}

export function revocationTypedData(rec: SignerRecord) {
  return { domain: DOMAIN, types: { Revocation: TYPES.Revocation }, primaryType: "Revocation" as const, message: { delegator: rec.masterAddress, delegationId: rec.ref, action: "revoke" } }
}

export type Intent = { venue: string; kind: MarketKind; symbol: string; notionalUsd: number; reduceOnly: boolean }
/** Live: may open and close. Wind-down: revoked or expired, may only close until the window ends. */
export type GrantPhase = "live" | "windDown" | "closed"
export type Authorization = { ok: true; release: () => Promise<void> } | { ok: false; reason: string }
export interface Authorizer { authorize(ref: string, intent: Intent): Promise<Authorization> }

const dayKey = (ms: number) => new Date(ms).toISOString().slice(0, 10)

/** Strings only, so it survives JSON to the client; uint256 fields are decimal strings. */
export function grantMessage(rec: SignerRecord) {
  const g = rec.grant
  return {
    delegator: rec.masterAddress, delegate: rec.agentAddress, delegationId: rec.ref, venue: rec.venue, scope: SCOPE,
    kinds: [...g.kinds].sort().join(","), symbols: g.symbols.length ? [...g.symbols].sort().join(",") : "*",
    maxOrderUsd: String(g.maxOrderUsd), maxLeverage: String(g.maxLeverage), maxDailyNotionalUsd: String(g.maxDailyNotionalUsd),
    maxTotalUsd: String(g.maxTotalUsd), windDownHours: String(g.windDownHours), expiresAt: String(g.expiresAt),
  }
}

/** The message with uint256 fields as bigint, the form signature checks need. */
function signableGrant(rec: SignerRecord) {
  const g = rec.grant
  return {
    ...grantMessage(rec), delegator: rec.masterAddress as `0x${string}`, delegate: rec.agentAddress as `0x${string}`,
    maxOrderUsd: BigInt(g.maxOrderUsd), maxLeverage: BigInt(g.maxLeverage), maxDailyNotionalUsd: BigInt(g.maxDailyNotionalUsd),
    maxTotalUsd: BigInt(g.maxTotalUsd), windDownHours: BigInt(g.windDownHours), expiresAt: BigInt(g.expiresAt),
  }
}

export function grantTypedData(rec: SignerRecord) {
  return { domain: DOMAIN, types: { Delegation: TYPES.Delegation }, primaryType: "Delegation" as const, message: grantMessage(rec) }
}

export class DelegationService implements Authorizer {
  private store: Store
  private masterKey: Buffer
  private attachments: Map<string, VenueAttachment>
  private now: () => number

  constructor(store: Store, masterKey: Buffer, attachments: VenueAttachment[], now: () => number = Date.now) {
    this.store = store
    this.masterKey = masterKey
    this.attachments = new Map(attachments.map((a) => [a.venue, a]))
    this.now = now
  }

  /** Step 1: mint the delegate key and hand back exactly what the user must sign. */
  async prepare(userId: string, input: { masterAddress: string; venue: string; terms: Omit<GrantTerms, "expiresAt"> & { expiresInDays: number } }) {
    const { masterAddress, venue, terms } = input
    if (!/^0x[0-9a-fA-F]{40}$/.test(masterAddress)) throw new Error("invalid master address")
    if (!this.attachments.has(venue)) throw new Error(`venue ${venue} not supported`)
    if (!Number.isInteger(terms.expiresInDays) || terms.expiresInDays < 1 || terms.expiresInDays > MAX_GRANT_DAYS) throw new Error(`expiresInDays must be 1-${MAX_GRANT_DAYS}`)
    const whole = (n: number) => Number.isInteger(n) && n >= 1
    if (!whole(terms.maxOrderUsd) || !whole(terms.maxDailyNotionalUsd) || !whole(terms.maxTotalUsd) || !whole(terms.maxLeverage) || terms.maxLeverage > 50) throw new Error("limits must be whole numbers (leverage 1-50)")
    if (!Number.isInteger(terms.windDownHours) || terms.windDownHours < 0 || terms.windDownHours > MAX_WIND_DOWN_HOURS) throw new Error(`windDownHours must be 0-${MAX_WIND_DOWN_HOURS}`)
    if (!terms.kinds.length || !terms.kinds.every((k) => k === "spot" || k === "perp")) throw new Error("kinds must be spot and/or perp")
    if (terms.symbols.some((s) => !/^[\w.@/-]+$/.test(s))) throw new Error("invalid symbol")

    const key = generatePrivateKey()
    const rec: SignerRecord = {
      ref: randomUUID(), userId, venue, masterAddress: masterAddress.toLowerCase(), agentAddress: privateKeyToAccount(key).address,
      ciphertext: encryptKey(key, this.masterKey), status: "pending", createdAt: this.now(),
      grant: { kinds: [...new Set(terms.kinds)], symbols: [...new Set(terms.symbols)], maxOrderUsd: terms.maxOrderUsd, maxLeverage: terms.maxLeverage, maxDailyNotionalUsd: terms.maxDailyNotionalUsd, maxTotalUsd: terms.maxTotalUsd, windDownHours: terms.windDownHours, expiresAt: Math.floor(this.now() / 1000) + terms.expiresInDays * 86400 },
    }
    await this.store.saveSigner(rec)
    return { delegationId: rec.ref, delegateAddress: rec.agentAddress, agentName: venueAgentName(rec), typedData: grantTypedData(rec) }
  }

  private async owned(userId: string, ref: string) {
    const rec = await this.store.getSigner(ref)
    if (!rec || rec.userId !== userId) throw new Error("delegation not found")
    return rec
  }

  /** Step 1b: pass the user's signed venue approval through, only for this delegation's own key and name. */
  async submitVenueApproval(userId: string, ref: string, signed: unknown) {
    const rec = await this.owned(userId, ref)
    if (rec.status !== "pending") throw new Error("delegation is not waiting for approval")
    const venue = this.attachments.get(rec.venue)!
    if (!venue.submitApproval) throw new Error(`approve the delegate on ${rec.venue} directly`)
    await venue.submitApproval(signed, { delegate: rec.agentAddress, agentName: venueAgentName(rec) })
  }

  async revocationFor(userId: string, ref: string) {
    return revocationTypedData(await this.owned(userId, ref))
  }

  /** Step 2: the user's signature must recover to the delegator and the venue must already list the delegate. */
  async activate(userId: string, ref: string, signature: `0x${string}`): Promise<SignerRecord> {
    const rec = await this.owned(userId, ref)
    if (rec.status === "revoked") throw new Error("delegation revoked")
    if (rec.grant.expiresAt * 1000 <= this.now()) throw new Error("grant expired")
    const valid = await verifyTypedData({
      address: rec.masterAddress as `0x${string}`, signature, domain: DOMAIN, types: { Delegation: TYPES.Delegation }, primaryType: "Delegation",
      message: signableGrant(rec),
    }).catch(() => false)
    if (!valid) throw new Error("signature does not match the grant")
    if (!(await this.attachments.get(rec.venue)!.verify(rec.masterAddress, rec.agentAddress))) throw new Error(`approve the delegate on ${rec.venue} first`)
    const active = { ...rec, status: "active" as const, signature }
    await this.store.saveSigner(active)
    return active
  }

  /** Revocation is itself signed by the delegator, and takes effect at once. */
  async revoke(userId: string, ref: string, signature: `0x${string}`) {
    const rec = await this.owned(userId, ref)
    const valid = await verifyTypedData({
      address: rec.masterAddress as `0x${string}`, signature, domain: DOMAIN, types: { Revocation: TYPES.Revocation }, primaryType: "Revocation",
      message: { delegator: rec.masterAddress as `0x${string}`, delegationId: ref, action: "revoke" },
    }).catch(() => false)
    if (!valid) throw new Error("signature does not match the revocation")
    if (rec.status !== "revoked") await this.store.saveSigner({ ...rec, status: "revoked", revokedAt: this.now() })
  }

  /** Where a delegation stands right now. Pending delegations never had a key in use, so they have no wind-down. */
  phase(rec: SignerRecord): GrantPhase {
    const now = this.now()
    const expiredAt = rec.grant.expiresAt * 1000
    if (rec.status === "active" && expiredAt > now) return "live"
    if (rec.status === "pending" || (rec.status === "revoked" && rec.revokedAt === undefined)) return "closed"
    const endedAt = rec.status === "revoked" ? Math.min(rec.revokedAt!, expiredAt) : expiredAt
    return now < endedAt + rec.grant.windDownHours * 3600_000 ? "windDown" : "closed"
  }

  /**
   * The encrypted key, but only while the grant is live. The one door to key
   * material. `closeOnly` callers (who wrap the key in a close-only signer) may
   * also have it during the wind-down window.
   */
  async ciphertextFor(ref: string, opts: { closeOnly?: boolean } = {}): Promise<string | undefined> {
    const rec = await this.store.getSigner(ref)
    if (!rec) return undefined
    const phase = this.phase(rec)
    return phase === "live" || (phase === "windDown" && opts.closeOnly) ? rec.ciphertext : undefined
  }

  /**
   * Called before every order. Closes may shrink risk past the money caps, but
   * never leave the signed scope. After revoke or expiry only closes pass, and
   * only inside the signed wind-down window.
   */
  async authorize(ref: string, i: Intent): Promise<Authorization> {
    const rec = await this.store.getSigner(ref)
    if (!rec) return { ok: false, reason: "no delegation" }
    const phase = this.phase(rec)
    const ended = rec.status === "active" ? "grant expired" : `delegation ${rec.status}`
    if (phase === "closed" || (phase === "windDown" && !i.reduceOnly)) return { ok: false, reason: ended }
    const g = rec.grant
    if (rec.venue !== i.venue) return { ok: false, reason: "venue outside grant" }
    if (!g.kinds.includes(i.kind)) return { ok: false, reason: `${i.kind} outside grant` }
    if (g.symbols.length && !g.symbols.includes(grantSymbol(i.kind, i.symbol))) return { ok: false, reason: `${i.symbol} outside grant` }
    if (i.reduceOnly) {
      await this.store.addOpenNotional(ref, -i.notionalUsd)
      return { ok: true, release: async () => { await this.store.addOpenNotional(ref, i.notionalUsd) } }
    }
    if (i.notionalUsd > g.maxOrderUsd) return { ok: false, reason: "order exceeds grant max order" }
    const open = await this.store.addOpenNotional(ref, i.notionalUsd)
    if (open > g.maxTotalUsd) {
      await this.store.addOpenNotional(ref, -i.notionalUsd)
      return { ok: false, reason: "grant total limit reached" }
    }
    const day = dayKey(this.now())
    const total = await this.store.addDailyNotional(ref, day, i.notionalUsd)
    if (total > g.maxDailyNotionalUsd) {
      await this.store.addDailyNotional(ref, day, -i.notionalUsd)
      await this.store.addOpenNotional(ref, -i.notionalUsd)
      return { ok: false, reason: "grant daily limit reached" }
    }
    return { ok: true, release: async () => { await this.store.addDailyNotional(ref, day, -i.notionalUsd); await this.store.addOpenNotional(ref, -i.notionalUsd) } }
  }
}
