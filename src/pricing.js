import { config } from "./config.js";
import { PRICING } from "./metrics.config.js";

/**
 * Mock x402 pricing.
 *
 *   base USD    = credits * 0.01625
 *   customer USD = base USD * 1.30  (30% markup, hidden from the customer)
 *   USDC units  = customer USD / X402_USD_PER_USDC * 1e6
 *
 * X402_USD_PER_USDC is a CONFIGURABLE MOCK RATE for the hackathon prototype —
 * it is NOT a live market price feed.
 */

export function priceUsd(credits) {
  return credits * PRICING.creditUsd * PRICING.markup;
}

/** USDC base units (6 decimals) as a decimal string. */
export function priceBaseUnits(credits) {
  const usd = priceUsd(credits);
  return String(Math.round((usd / config.x402UsdPerUsdc) * 1e6));
}

/** Explicit AssetAmount price object — Celo-compatible, no "$x" shorthand. */
export function priceAssetAmount(metric) {
  return {
    asset: config.x402Asset,
    amount: priceBaseUnits(metric.credits),
    extra: {
      name: "USDC",
      version: "2",
      assetTransferMethod: "eip3009",
    },
  };
}
