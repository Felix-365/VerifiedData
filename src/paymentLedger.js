import crypto from "node:crypto";
import { eq, and, or, lt, desc } from "drizzle-orm";
import { decodePaymentSignatureHeader, decodePaymentResponseHeader } from "@x402/core/http";
import { schema, normalizeWalletAddress } from "./db/index.js";
import { signatureKey } from "./paymentIdempotency.js";

/**
 * PostgreSQL-backed payment ledger + usage tracking for /v1/data/:queryId.
 *
 * Used only when a database handle is configured; the no-db path keeps the
 * legacy in-memory idempotency cache (paymentIdempotency.js).
 *
 * Guarantees:
 * - A 'pending' payments row exists BEFORE facilitator settlement; premium
 *   data is still only released by the x402 middleware after a successful
 *   settle — inserting a row never releases data by itself.
 * - paymentSignatureHash UNIQUE => one row per payment signature, surviving
 *   restarts. claimToken fences the in-flight writer so a stale takeover or a
 *   zombie finalize cannot corrupt the new owner's row.
 * - Raw PAYMENT-SIGNATURE payloads are never stored — only their sha256.
 */

const PENDING_STALE_MS = 15 * 60 * 1000;
const MAX_REPLAY_BODY_BYTES = 256 * 1024;

function tryDecodePaymentSignature(header) {
  try {
    return decodePaymentSignatureHeader(String(header));
  } catch {
    return null;
  }
}

/** Best-effort extraction of payer/amount/asset/network from a v2 payload. */
function extractPaymentFields(payload) {
  const out = { payerAddress: null, amountUnits: null, assetAddress: null, network: null };
  if (!payload || typeof payload !== "object") return out;
  const accepted = payload.accepted ?? payload.requirements ?? null;
  const auth = payload.payload?.authorization ?? payload.authorization ?? null;
  const from = auth?.from ?? payload.payload?.from ?? null;
  if (typeof from === "string" && /^0x[0-9a-fA-F]{40}$/.test(from)) {
    try {
      out.payerAddress = normalizeWalletAddress(from);
    } catch { /* keep null */ }
  }
  if (accepted && typeof accepted === "object") {
    if (accepted.network) out.network = String(accepted.network).slice(0, 64);
    if (accepted.asset) out.assetAddress = String(accepted.asset).toLowerCase();
    const amt = Number(accepted.amount);
    if (Number.isFinite(amt) && amt >= 0) out.amountUnits = Math.trunc(amt);
  }
  return out;
}

/**
 * Resolve the VerifiedData customer/agent row for an authenticated Self agent.
 * Returns nulls when the agent is not registered to a customer — ownership is
 * recorded as unknown rather than invented.
 */
export async function resolveOwnership(db, agent) {
  if (!db || !agent) return { customerId: null, agentRowId: null };
  const selfAgentId = agent.agentId != null ? Number(agent.agentId) : null;
  const conditions = [];
  if (Number.isInteger(selfAgentId)) conditions.push(eq(schema.agents.agentId, selfAgentId));
  const addr = agent.address ? String(agent.address).toLowerCase() : null;
  if (addr && /^0x[0-9a-f]{40}$/.test(addr)) {
    conditions.push(eq(schema.agents.agentAddress, addr));
  }
  if (!conditions.length) return { customerId: null, agentRowId: null };
  const rows = await db
    .select({ id: schema.agents.id, customerId: schema.agents.customerId })
    .from(schema.agents)
    .where(or(...conditions))
    .limit(1);
  const row = rows[0];
  return row ? { customerId: row.customerId, agentRowId: row.id } : { customerId: null, agentRowId: null };
}

/**
 * Begin (or dedup) a payment for an incoming PAYMENT-SIGNATURE.
 * Must be called only for premium metrics after metricGuard passed.
 *
 * @returns {Promise<{action:"new",id:string,claimToken:string}
 *   | {action:"replay",httpStatus:number,body:unknown}
 *   | {action:"busy"} | {action:"blocked"}>}
 */
export async function beginPayment({ db, req }) {
  const sigHeader = req.headers["payment-signature"];
  const hash = signatureKey(sigHeader);
  const payload = tryDecodePaymentSignature(sigHeader);
  const fields = extractPaymentFields(payload);
  const ownership = await resolveOwnership(db, req.agent);
  const selfAgentId = req.agent?.agentId != null ? Number(req.agent.agentId) : null;
  const agentAddress = req.agent?.address ? String(req.agent.address).toLowerCase() : null;

  const inserted = await db
    .insert(schema.payments)
    .values({
      customerId: ownership.customerId,
      agentId: ownership.agentRowId,
      selfAgentId: Number.isInteger(selfAgentId) ? selfAgentId : null,
      agentAddress,
      payerAddress: fields.payerAddress,
      metricQueryId: Number(req.params.queryId),
      amountUnits: fields.amountUnits,
      assetAddress: fields.assetAddress,
      network: fields.network,
      paymentSignatureHash: hash,
      status: "pending",
    })
    .onConflictDoNothing({ target: schema.payments.paymentSignatureHash })
    .returning({ id: schema.payments.id, claimToken: schema.payments.claimToken });

  if (inserted.length) {
    return { action: "new", id: inserted[0].id, claimToken: inserted[0].claimToken };
  }

  // Conflict — inspect the existing row.
  const [row] = await db
    .select()
    .from(schema.payments)
    .where(eq(schema.payments.paymentSignatureHash, hash))
    .limit(1);
  if (!row) return { action: "busy" }; // vanished between insert and select; treat as busy

  if (row.status === "settled") {
    if (row.responseStatus == null || row.responseBody == null) {
      return { action: "blocked" }; // settled but no replayable body — never re-settle
    }
    return { action: "replay", id: row.id, httpStatus: row.responseStatus, body: row.responseBody };
  }
  if (row.status === "reconciliation_required") {
    return { action: "blocked" };
  }

  // pending | failed -> attempt to (re)claim atomically.
  const newClaim = crypto.randomUUID();
  const staleBefore = new Date(Date.now() - PENDING_STALE_MS);
  const reclaimable =
    row.status === "failed"
      ? eq(schema.payments.status, "failed")
      : and(eq(schema.payments.status, "pending"), lt(schema.payments.updatedAt, staleBefore));

  const reclaimed = await db
    .update(schema.payments)
    .set({
      status: "pending",
      claimToken: newClaim,
      txHash: null,
      settledAt: null,
      responseStatus: null,
      responseBody: null,
      error: null,
      updatedAt: new Date(),
    })
    .where(and(eq(schema.payments.id, row.id), eq(schema.payments.claimToken, row.claimToken), reclaimable))
    .returning({ id: schema.payments.id });

  if (!reclaimed.length) return { action: "busy" };
  return { action: "new", id: row.id, claimToken: newClaim };
}

/**
 * Attach finish-time finalization: reads the PAYMENT-RESPONSE settlement
 * header (set by the x402 middleware after a successful settle) and the
 * captured response body, then updates the payments row and writes a
 * usage_logs entry. All DB work is fire-and-forget — it must never break or
 * delay the client response.
 */
export function attachPaymentFinish(req, res, db, paymentId, claimToken) {
  let capturedBody;
  const origJson = res.json.bind(res);
  res.json = (body) => {
    capturedBody = body;
    return origJson(body);
  };

  res.on("finish", () => {
    void finalizePaymentAndLogUsage({
      db,
      req,
      res,
      paymentId,
      claimToken,
      capturedBody,
    }).catch((err) => {
      // Never leak internals; a ledger failure must not fail the request.
      console.error("[ledger] finalize failed:", err?.message || err);
    });
  });
}

async function finalizePaymentAndLogUsage({ db, req, res, paymentId, claimToken, capturedBody }) {
  const completedAt = new Date();
  const httpStatus = res.statusCode;
  const handlerRan = Boolean(req._vdHandlerRan);

  // ── Payment finalization (only for requests that own a pending row) ──
  if (paymentId && claimToken) {
    let settle = null;
    const prHeader = res.getHeader("payment-response");
    if (prHeader) {
      try {
        settle = decodePaymentResponseHeader(String(prHeader));
      } catch {
        settle = null;
      }
    }

    let status;
    let txHash = null;
    let settledAt = null;
    let responseStatus = null;
    let responseBody = null;
    let payerAddress = null;
    let amountUnits = null;
    let error = null;

    if (httpStatus < 400 && settle?.success === true) {
      status = "settled";
      txHash = typeof settle.transaction === "string" ? settle.transaction.slice(0, 66) : null;
      settledAt = completedAt;
      responseStatus = httpStatus;
      try {
        // Normalize BigInt -> Number so the replay body round-trips through JSON.
        const safe = JSON.parse(
          JSON.stringify(capturedBody ?? null, (_k, v) => (typeof v === "bigint" ? Number(v) : v))
        );
        if (Buffer.byteLength(JSON.stringify(safe)) <= MAX_REPLAY_BODY_BYTES) {
          responseBody = safe;
        }
      } catch {
        responseBody = null; // unserializable body — skip replay cache
      }
      if (typeof settle.payer === "string" && /^0x[0-9a-fA-F]{40}$/.test(settle.payer)) {
        try {
          payerAddress = normalizeWalletAddress(settle.payer);
        } catch { /* keep null */ }
      }
      const amt = Number(settle.amount);
      if (Number.isFinite(amt) && amt >= 0) amountUnits = Math.trunc(amt);
    } else if (settle && settle.success === false) {
      // Facilitator gave a definitive rejection — safe to mark failed.
      status = "failed";
      error = String(settle.errorReason || settle.errorMessage || "settlement rejected").slice(0, 500);
    } else if (handlerRan) {
      // Handler ran (payment was verified) but no success receipt arrived:
      // settlement outcome is ambiguous (timeout / facilitator error).
      // NEVER mark failed — a tx may exist. Requires reconciliation.
      status = "reconciliation_required";
      error = "settlement outcome ambiguous";
    } else {
      // Rejected before the handler ran: verify failed or payment-error —
      // the middleware never reaches settlement on this path.
      status = "failed";
      error = `request rejected before settlement (http ${httpStatus})`;
    }

    await db
      .update(schema.payments)
      .set({
        status,
        txHash,
        settledAt,
        responseStatus,
        responseBody,
        payerAddress: payerAddress ?? undefined,
        amountUnits: amountUnits ?? undefined,
        error,
        updatedAt: completedAt,
      })
      .where(
        and(
          eq(schema.payments.id, paymentId),
          eq(schema.payments.claimToken, claimToken),
          eq(schema.payments.status, "pending")
        )
      );
  }

  // ── Usage log: every request that reached the data handler ──
  if (!handlerRan || !req.metric) return;
  const ownership = await resolveOwnership(db, req.agent);
  const selfAgentId = req.agent?.agentId != null ? Number(req.agent.agentId) : null;
  const agentAddress = req.agent?.address ? String(req.agent.address).toLowerCase() : null;
  const accessType = req.metric.tier === "premium" ? "paid" : "free";
  const requestedAt = req._vdStartDate ?? completedAt;

  await db.insert(schema.usageLogs).values({
    customerId: ownership.customerId,
    agentId: ownership.agentRowId,
    selfAgentId: Number.isInteger(selfAgentId) ? selfAgentId : null,
    agentAddress,
    paymentId: paymentId ?? null,
    metricQueryId: Number(req.params.queryId),
    accessType,
    httpStatus,
    requestedAt,
    completedAt,
    durationMs: Math.max(0, completedAt.getTime() - requestedAt.getTime()),
  });
}

/** List payments for a customer (newest first). */
export async function listPayments(db, customerId, { limit = 20, offset = 0 } = {}) {
  return db
    .select()
    .from(schema.payments)
    .where(eq(schema.payments.customerId, customerId))
    .orderBy(desc(schema.payments.createdAt))
    .limit(limit)
    .offset(offset);
}

export async function getPaymentForCustomer(db, customerId, id) {
  const rows = await db
    .select()
    .from(schema.payments)
    .where(and(eq(schema.payments.id, id), eq(schema.payments.customerId, customerId)))
    .limit(1);
  return rows[0] ?? null;
}

/** List usage logs for a customer (newest first). */
export async function listUsage(db, customerId, { limit = 20, offset = 0 } = {}) {
  return db
    .select()
    .from(schema.usageLogs)
    .where(eq(schema.usageLogs.customerId, customerId))
    .orderBy(desc(schema.usageLogs.requestedAt))
    .limit(limit)
    .offset(offset);
}

/** Aggregated usage stats for a customer. */
export async function usageSummary(db, customerId) {
  const rows = await db
    .select({
      accessType: schema.usageLogs.accessType,
      metricQueryId: schema.usageLogs.metricQueryId,
      httpStatus: schema.usageLogs.httpStatus,
    })
    .from(schema.usageLogs)
    .where(eq(schema.usageLogs.customerId, customerId));

  const byMetric = new Map();
  let free = 0;
  let paid = 0;
  let errors = 0;
  for (const r of rows) {
    const m = byMetric.get(r.metricQueryId) ?? { metricQueryId: r.metricQueryId, requests: 0, free: 0, paid: 0 };
    m.requests += 1;
    if (r.accessType === "paid") { m.paid += 1; paid += 1; } else { m.free += 1; free += 1; }
    if (r.httpStatus >= 400) errors += 1;
    byMetric.set(r.metricQueryId, m);
  }

  const paidRows = await db
    .select({ amountUnits: schema.payments.amountUnits })
    .from(schema.payments)
    .where(and(eq(schema.payments.customerId, customerId), eq(schema.payments.status, "settled")));
  const totalPaidUnits = paidRows.reduce((s, r) => s + (r.amountUnits ?? 0), 0);

  return {
    totalRequests: rows.length,
    freeRequests: free,
    paidRequests: paid,
    errorResponses: errors,
    settledPayments: paidRows.length,
    totalPaidUnits,
    byMetric: [...byMetric.values()].sort((a, b) => b.requests - a.requests),
  };
}
