import { randomUUID } from "node:crypto"
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts"
import { verifyTypedData } from "viem"
import { encryptKey } from "./venues/agent-signer.ts"
import type { Store } from "./store.ts"
import type { GrantTerms, MarketKind, SignerRecord } from "./types.ts"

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

/** Proof that the venue itself treats the delegate as unable to move funds. */
export interface VenueAttachment {
  venue: string
  verify(delegator: string, delegate: string): Promise<boolean>
}

export type Intent = { venue: string; kind: MarketKind; symbol: string; notionalUsd: number; reduceOnly: boolean }
export type Authorization = { ok: true; release: () => Promise<void> } | { ok: false; reason: string }
export interface Authorizer { authorize(ref: string, intent: Intent): Promise<Authorization> }

const dayKey = (ms: number) => new Date(ms).toISOString().slice(0, 10)

/** Strings only, so it survives JSON to the client; uint256 fields are decimal strings. */
export function grantMessage(rec: SignerRecord) {
  const g = rec.grant
  return {
    delegator: rec.masterAddress, delegate: rec.agentAddress, delegationId: rec.ref, venue: rec.venue, scope: SCOPE,
    kinds: [...g.kinds].sort().join(","), symbols: g.symbols.length ? [...g.symbols].sort().join(",") : "*",
    maxOrderUsd: String(g.maxOrderUsd), maxLeverage: String(g.maxLeverage), maxDailyNotionalUsd: String(g.maxDailyNotionalUsd), expiresAt: String(g.expiresAt),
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
    if (!whole(terms.maxOrderUsd) || !whole(terms.maxDailyNotionalUsd) || !whole(terms.maxLeverage) || terms.maxLeverage > 50) throw new Error("limits must be whole numbers (leverage 1-50)")
    if (!terms.kinds.length || !terms.kinds.every((k) => k === "spot" || k === "perp")) throw new Error("kinds must be spot and/or perp")
    if (terms.symbols.some((s) => !/^[\w.@/-]+$/.test(s))) throw new Error("invalid symbol")

    const key = generatePrivateKey()
    const rec: SignerRecord = {
      ref: randomUUID(), userId, venue, masterAddress: masterAddress.toLowerCase(), agentAddress: privateKeyToAccount(key).address,
      ciphertext: encryptKey(key, this.masterKey), status: "pending", createdAt: this.now(),
      grant: { kinds: [...new Set(terms.kinds)], symbols: [...new Set(terms.symbols)], maxOrderUsd: terms.maxOrderUsd, maxLeverage: terms.maxLeverage, maxDailyNotionalUsd: terms.maxDailyNotionalUsd, expiresAt: Math.floor(this.now() / 1000) + terms.expiresInDays * 86400 },
    }
    await this.store.saveSigner(rec)
    return { delegationId: rec.ref, delegateAddress: rec.agentAddress, typedData: grantTypedData(rec) }
  }

  private async owned(userId: string, ref: string) {
    const rec = await this.store.getSigner(ref)
    if (!rec || rec.userId !== userId) throw new Error("delegation not found")
    return rec
  }

  /** Step 2: the user's signature must recover to the delegator and the venue must already list the delegate. */
  async activate(userId: string, ref: string, signature: `0x${string}`): Promise<SignerRecord> {
    const rec = await this.owned(userId, ref)
    if (rec.status === "revoked") throw new Error("delegation revoked")
    if (rec.grant.expiresAt * 1000 <= this.now()) throw new Error("grant expired")
    const valid = await verifyTypedData({
      address: rec.masterAddress as `0x${string}`, signature, domain: DOMAIN, types: { Delegation: TYPES.Delegation }, primaryType: "Delegation",
      message: { ...grantMessage(rec), delegator: rec.masterAddress as `0x${string}`, delegate: rec.agentAddress as `0x${string}`, maxOrderUsd: BigInt(rec.grant.maxOrderUsd), maxLeverage: BigInt(rec.grant.maxLeverage), maxDailyNotionalUsd: BigInt(rec.grant.maxDailyNotionalUsd), expiresAt: BigInt(rec.grant.expiresAt) },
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
    await this.store.saveSigner({ ...rec, status: "revoked" })
  }

  /** The encrypted key, but only while the grant is live. The one door to key material. */
  async ciphertextFor(ref: string): Promise<string | undefined> {
    const rec = await this.store.getSigner(ref)
    return rec && rec.status === "active" && rec.grant.expiresAt * 1000 > this.now() ? rec.ciphertext : undefined
  }

  /** Called before every order. Closes may shrink risk past the money caps, but never leave the signed scope. */
  async authorize(ref: string, i: Intent): Promise<Authorization> {
    const rec = await this.store.getSigner(ref)
    if (!rec) return { ok: false, reason: "no delegation" }
    if (rec.status !== "active") return { ok: false, reason: `delegation ${rec.status}` }
    if (rec.grant.expiresAt * 1000 <= this.now()) return { ok: false, reason: "grant expired" }
    const g = rec.grant
    if (rec.venue !== i.venue) return { ok: false, reason: "venue outside grant" }
    if (!g.kinds.includes(i.kind)) return { ok: false, reason: `${i.kind} outside grant` }
    if (g.symbols.length && !g.symbols.includes(i.symbol)) return { ok: false, reason: `${i.symbol} outside grant` }
    if (i.reduceOnly) return { ok: true, release: async () => {} }
    if (i.notionalUsd > g.maxOrderUsd) return { ok: false, reason: "order exceeds grant max order" }
    const day = dayKey(this.now())
    const total = await this.store.addDailyNotional(ref, day, i.notionalUsd)
    if (total > g.maxDailyNotionalUsd) {
      await this.store.addDailyNotional(ref, day, -i.notionalUsd)
      return { ok: false, reason: "grant daily limit reached" }
    }
    return { ok: true, release: async () => { await this.store.addDailyNotional(ref, day, -i.notionalUsd) } }
  }
}
