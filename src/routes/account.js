import { Router } from "express";
import { requireCustomer } from "./auth.js";
import { listPayments, getPaymentForCustomer, listUsage, usageSummary } from "../paymentLedger.js";

/**
 * Customer-facing payment & usage history. SIWE session required; every query
 * is scoped to req.customer.id so one customer can never see another's data.
 * Requires a database handle — answers 503 when DB is not configured.
 *
 * Auth middleware is applied per-route (not router.use) so mounting this
 * router cannot intercept unrelated paths.
 * Response bodies stored for x402 replay are never exposed here.
 */

const h = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

const MAX_LIMIT = 100;
const DEFAULT_LIMIT = 20;

function pageParams(req) {
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || DEFAULT_LIMIT, 1), MAX_LIMIT);
  const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);
  return { limit, offset };
}

function paymentDto(p) {
  return {
    id: p.id,
    metricQueryId: p.metricQueryId,
    selfAgentId: p.selfAgentId,
    agentAddress: p.agentAddress,
    payerAddress: p.payerAddress,
    amountUnits: p.amountUnits,
    assetAddress: p.assetAddress,
    network: p.network,
    txHash: p.txHash,
    status: p.status,
    createdAt: p.createdAt,
    settledAt: p.settledAt,
  };
}

function usageDto(u) {
  return {
    id: u.id,
    metricQueryId: u.metricQueryId,
    selfAgentId: u.selfAgentId,
    agentAddress: u.agentAddress,
    paymentId: u.paymentId,
    accessType: u.accessType,
    httpStatus: u.httpStatus,
    requestedAt: u.requestedAt,
    completedAt: u.completedAt,
    durationMs: u.durationMs,
  };
}

export function createAccountRouter({ db } = {}) {
  const router = Router();

  const dbRequired = (_req, res, next) =>
    db ? next() : res.status(503).json({ ok: false, error: "account history is not configured" });
  const guard = [dbRequired, requireCustomer(db)];

  // GET /payments — customer's payment history (paginated).
  router.get("/payments", ...guard, h(async (req, res) => {
    const { limit, offset } = pageParams(req);
    const rows = await listPayments(db, req.customer.id, { limit, offset });
    res.json({ ok: true, payments: rows.map(paymentDto), limit, offset });
  }));

  // GET /payments/:id — one payment, customer-scoped (404 otherwise).
  router.get("/payments/:id", ...guard, h(async (req, res) => {
    const row = await getPaymentForCustomer(db, req.customer.id, req.params.id);
    if (!row) return res.status(404).json({ ok: false, error: "payment not found" });
    res.json({ ok: true, payment: paymentDto(row) });
  }));

  // GET /usage — customer's API usage log (paginated).
  router.get("/usage", ...guard, h(async (req, res) => {
    const { limit, offset } = pageParams(req);
    const rows = await listUsage(db, req.customer.id, { limit, offset });
    res.json({ ok: true, usage: rows.map(usageDto), limit, offset });
  }));

  // GET /usage/summary — aggregated stats.
  router.get("/usage/summary", ...guard, h(async (req, res) => {
    const summary = await usageSummary(db, req.customer.id);
    res.json({ ok: true, summary });
  }));

  return router;
}
