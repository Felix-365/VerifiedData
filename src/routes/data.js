import { config } from "../config.js";
import { getQuery, UpstreamError } from "../analyticsClient.js";
import { getMetricById } from "../metrics.config.js";
import {
  signatureKey,
  reservePayment,
  capturePaymentResponse,
} from "../paymentIdempotency.js";
import { beginPayment, attachPaymentFinish } from "../paymentLedger.js";

function upstreamErrorResponse(res, err) {
  const status = err.timedOut ? 504 : 502;
  console.error("[data] upstream error:", err.message);
  return res.status(status).json({
    ok: false,
    error: err.timedOut ? "Analytics upstream timed out" : "Analytics upstream error",
  });
}

/**
 * Guard: resolve the metric, verify data availability BEFORE any payment is
 * requested, and stash the upstream payload on req for the handler.
 *
 * - unknown / unmapped queryId        -> 404 (never payable)
 * - mapped but no snapshot data       -> 503 unavailable (never payable)
 * - upstream failure                  -> 502/504 (never payable)
 */
export async function metricGuard(req, res, next) {
  req._vdStartDate = new Date();
  const metric = getMetricById(req.params.queryId);
  if (!metric) {
    return res.status(404).json({ ok: false, error: "unknown metric" });
  }

  try {
    const data = await getQuery(metric.queryId);
    if (data?.available === false) {
      return res.status(503).json({
        ok: false,
        error: "metric data is temporarily unavailable",
      });
    }
    req.metric = metric;
    req.metricData = data;
    next();
  } catch (err) {
    if (err instanceof UpstreamError) return upstreamErrorResponse(res, err);
    next(err);
  }
}

/**
 * Idempotency guard: same PAYMENT-SIGNATURE => replay the stored response,
 * never re-verify or re-settle. Only successful (<400) responses are cached.
 */
export function idemGuard(db) {
  return async function idemGuardImpl(req, res, next) {
  const sig = req.headers["payment-signature"];
  if (!sig) {
    // Free path (or unpaid premium probe): still attach finish capture so
    // successful handler responses are usage-logged when a DB is configured.
    if (db) attachPaymentFinish(req, res, db, null, null);
    return next();
  }

  if (db) {
    // Persistent path: dedup + payment record + usage log in PostgreSQL.
    try {
      const r = await beginPayment({ db, req });
      if (r.action === "replay") {
        // Served from the stored response — count it as usage linked to the
        // original payment, but never re-finalize the payment row.
        req._vdHandlerRan = true;
        attachPaymentFinish(req, res, db, r.id ?? null, null);
        return res.status(r.httpStatus).json(r.body);
      }
      if (r.action === "busy") {
        return res.status(409).json({ ok: false, error: "payment already in progress" });
      }
      if (r.action === "blocked") {
        return res.status(409).json({ ok: false, error: "payment requires reconciliation" });
      }
      attachPaymentFinish(req, res, db, r.id, r.claimToken);
      return next();
    } catch (err) {
      console.error("[ledger] payment begin failed:", err?.message || err);
      return res.status(503).json({ ok: false, error: "payments temporarily unavailable" });
    }
  }

  // No database: legacy in-memory idempotency (single-process only).
  const key = signatureKey(sig);
  const reservation = reservePayment(key);
  if (reservation.status === "replay") {
    const { status, body } = reservation.entry;
    return res.status(status).json(body);
  }
  if (reservation.status === "busy") {
    return res.status(409).json({ ok: false, error: "payment already in progress" });
  }
  capturePaymentResponse(req, res, key);
  next();
  };
}

export function dataHandler(req, res) {
  req._vdHandlerRan = true;
  res.json({
    ok: true,
    source: {
      name: "celo-analytics-dashboard",
      upstream: config.analyticsApiBase,
    },
    metric: {
      queryId: req.metric.queryId,
      name: req.metric.name,
      tier: req.metric.tier,
    },
    fetchedAt: new Date().toISOString(),
    data: req.metricData,
  });
}

/**
 * Middleware chain for GET /v1/data/:queryId.
 * MUST be registered at app level (app.get("/v1/data/:queryId", ...)) so that
 * req.path keeps the full "/v1/data/<id>" form the x402 route pattern expects.
 */
export function dataChain({ paymentGate, db = null }) {
  return [
    metricGuard,
    idemGuard(db),
    (req, res, next) => paymentGate(req, res, next),
    dataHandler,
  ];
}
