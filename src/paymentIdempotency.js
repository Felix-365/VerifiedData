import crypto from "node:crypto";

/**
 * Payment idempotency for x402 requests.
 *
 * Key = sha256(PAYMENT-SIGNATURE header). An x402 payment payload is
 * single-use: replaying the same signature must never trigger a second
 * facilitator verify/settle or a second upstream fetch.
 *
 * Lifecycle: processing -> done (only successful <400 responses are cached).
 * Failed payments (402/4xx/5xx) are NOT cached so clients can retry.
 */

const TTL_MS = 5 * 60 * 1000;
const store = new Map();

function fresh(entry) {
  return entry && Date.now() - entry.createdAt < TTL_MS;
}

export function signatureKey(paymentSignatureHeader) {
  return crypto.createHash("sha256").update(String(paymentSignatureHeader)).digest("hex");
}

/** Returns the cached entry for a signature, or null. */
export function getPaymentEntry(key) {
  const entry = store.get(key);
  if (!entry) return null;
  if (!fresh(entry)) {
    store.delete(key);
    return null;
  }
  return entry;
}

/**
 * Reserve a signature for processing.
 * @returns {"new"|"replay"|"busy", entry?}
 *   "new"     — caller may proceed; entry.state === "processing"
 *   "replay"  — entry.state === "done", replay entry.response
 *   "busy"    — another request with the same signature is in flight
 */
export function reservePayment(key) {
  const entry = getPaymentEntry(key);
  if (entry?.state === "done") return { status: "replay", entry };
  if (entry?.state === "processing") return { status: "busy", entry };
  store.set(key, { state: "processing", createdAt: Date.now(), status: null, body: null });
  return { status: "new" };
}

/**
 * Mark the reserved signature complete. Only caches successful responses;
 * failures delete the reservation so the signature can be retried.
 */
export function finishPayment(key, httpStatus, body) {
  const entry = store.get(key);
  if (!entry || entry.state !== "processing") return;
  if (httpStatus >= 400) {
    store.delete(key);
    return;
  }
  entry.state = "done";
  entry.status = httpStatus;
  entry.body = body;
}

/** Attach finish-capture to a response for a reserved signature. */
export function capturePaymentResponse(req, res, key) {
  let captured;
  const origJson = res.json.bind(res);
  res.json = (body) => {
    captured = body;
    return origJson(body);
  };
  res.on("finish", () => {
    finishPayment(key, res.statusCode, captured);
  });
}

export function _resetPayments() {
  store.clear();
}
