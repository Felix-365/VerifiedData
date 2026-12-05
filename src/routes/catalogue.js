import { Router } from "express";
import { config } from "../config.js";
import { METRICS, PRICING, UNMAPPED_PREMIUM } from "../metrics.config.js";
import { priceUsd, priceBaseUnits } from "../pricing.js";

/**
 * GET /catalogue — public metric catalogue for the customer dashboard.
 *
 * /v1/metrics intentionally strips premium metrics (it is the free agent feed);
 * the marketplace needs the full classification + pricing, which is public
 * information anyway (the same numbers appear in every 402 response).
 * No authentication required; contains no customer data.
 */
export const catalogueRouter = Router();

catalogueRouter.get("/", (_req, res) => {
  const metrics = [...METRICS.values()]
    .map((m) => ({
      queryId: m.queryId,
      name: m.name,
      tier: m.tier,
      credits: m.credits,
      priceUsd: m.tier === "premium" ? priceUsd(m.credits) : 0,
      priceBaseUnits: m.tier === "premium" ? priceBaseUnits(m.credits) : null,
    }))
    .sort((a, b) => a.queryId - b.queryId);

  res.json({
    ok: true,
    pricing: {
      creditUsd: PRICING.creditUsd,
      markup: PRICING.markup,
      note: `USDC on ${config.x402NetworkLabel}; mock rate for the hackathon prototype.`,
    },
    unmappedPremium: UNMAPPED_PREMIUM,
    metrics,
  });
});
