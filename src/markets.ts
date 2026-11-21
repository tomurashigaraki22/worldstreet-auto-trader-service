/**
 * Perp coin -> the spot token that tracks it on Hyperliquid. A carry pair is
 * long the spot token and short the perp. Grants name the perp coin ("BTC");
 * a spot leg in the paired token counts as the same market.
 */
export const SPOT_FOR_PERP: Record<string, string> = {
  BTC: "UBTC",
  ETH: "UETH",
  SOL: "USOL",
  HYPE: "HYPE",
  ZEC: "UZEC",
  PUMP: "UPUMP",
}

const PERP_FOR_SPOT: Record<string, string> = Object.fromEntries(Object.entries(SPOT_FOR_PERP).map(([p, s]) => [s, p]))

/** The market a grant's symbol list is checked against. */
export function grantSymbol(kind: "spot" | "perp", symbol: string): string {
  return kind === "spot" ? (PERP_FOR_SPOT[symbol] ?? symbol) : symbol
}
