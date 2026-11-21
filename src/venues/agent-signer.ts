import { privateKeyToAccount } from "viem/accounts"
import { signL1Action } from "@nktkas/hyperliquid/signing"
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto"
import { closeOnly, tradeOnly, type SignerProvider, type TradeSigner } from "../signer.ts"

/** AES-256-GCM envelope for agent keys at rest. Swap for KMS in production. */
export function encryptKey(secretHex: string, masterKey: Buffer): string {
  const iv = randomBytes(12)
  const c = createCipheriv("aes-256-gcm", masterKey, iv)
  const ct = Buffer.concat([c.update(secretHex, "utf8"), c.final()])
  return Buffer.concat([iv, c.getAuthTag(), ct]).toString("base64")
}

export function decryptKey(blob: string, masterKey: Buffer): string {
  const b = Buffer.from(blob, "base64")
  const d = createDecipheriv("aes-256-gcm", masterKey, b.subarray(0, 12))
  d.setAuthTag(b.subarray(12, 28))
  return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString("utf8")
}

/** Hyperliquid agent wallets: keys the user approved to trade, never to withdraw. */
export class HyperliquidAgentSigners implements SignerProvider {
  private lookupCiphertext: (ref: string, opts: { closeOnly?: boolean }) => Promise<string | undefined>
  private masterKey: Buffer

  constructor(lookupCiphertext: (ref: string, opts: { closeOnly?: boolean }) => Promise<string | undefined>, masterKey: Buffer) {
    this.lookupCiphertext = lookupCiphertext
    this.masterKey = masterKey
  }

  async get(signerRef: string, opts: { closeOnly?: boolean } = {}): Promise<TradeSigner> {
    const blob = await this.lookupCiphertext(signerRef, opts)
    if (!blob) throw new Error(`No signer for ${signerRef}`)
    const wallet = privateKeyToAccount(decryptKey(blob, this.masterKey) as `0x${string}`)
    const signer = tradeOnly({
      address: wallet.address,
      signAction: (action, nonce) => signL1Action({ wallet, action: action as any, nonce, isTestnet: false }),
    })
    return opts.closeOnly ? closeOnly(signer) : signer
  }
}
