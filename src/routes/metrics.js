import { Router } from "express";
import { config } from "../config.js";
import { getDashboard, UpstreamError } from "../analyticsClient.js";
import { isFreeQueryId } from "../metrics.config.js";

export const metricsRouter = Router();

/**
 * Keep only free-tier metrics with usable data in a dashboard payload.
 * Premium, unmapped, and unavailable (available:false) query IDs are
 * stripped so /v1/metrics can never bypass the x402 payment gate on
 * /v1/data/:queryId or advertise metrics that would return 503.
 */
function filterFreeMetrics(payload) {
  const sections = payload?.sections;
  if (!sections || typeof sections !== "object") return payload;
  const filtered = { ...payload, sections: {} };
  for (const [section, items] of Object.entries(sections)) {
    filtered.sections[section] = Array.isArray(items)
      ? items.filter(
          (item) => isFreeQueryId(item?.queryId) && item?.available !== false
        )
      : items;
  }
  return filtered;
}

// Requires Self Agent ID verification (applied in server.js). Free metrics
// only — premium metrics are stripped from the response.
metricsRouter.get("/", async (req, res, next) => {
  try {
    const data = await getDashboard(req.query.section);
    res.json({
      ok: true,
      source: {
        name: "celo-analytics-dashboard",
        upstream: config.analyticsApiBase,
      },
      fetchedAt: new Date().toISOString(),
      data: filterFreeMetrics(data),
    });
  } catch (err) {
    if (err instanceof UpstreamError) {
      const status = err.timedOut ? 504 : 502;
      // Do not leak upstream internals to API consumers.
      console.error("[metrics] upstream error:", err.message);
      return res.status(status).json({
        ok: false,
        error: err.timedOut ? "Analytics upstream timed out" : "Analytics upstream error",
      });
    }
    next(err);
  }
});
