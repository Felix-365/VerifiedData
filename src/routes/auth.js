import { Router } from "express";
import crypto from "node:crypto";
import { SiweMessage } from "siwe";
import { eq, and, gt, isNull } from "drizzle-orm";
import { config } from "../config.js";
import { schema, normalizeWalletAddress } from "../db/index.js";

/**
 * Wallet (SIWE / EIP-4361) customer authentication.
 *
 * Identity separation (do not conflate):
 *   - this session  -> the CUSTOMER using the web app
 *   - x-self-agent-*-> the AGENT making data requests (SelfAgentVerifier)
 *   - PAYMENT-SIGNATURE -> the WALLET paying for a request (x402)
 * They may be three different addresses.
 *
 * Requires a database handle; routes answer 503 when DB is not configured.
 */

const NONCE_TTL_MS = 10 * 60 * 1000;
const COOKIE_NAME = "vd_session";
const SHA256 = (s) => crypto.createHash("sha256").update(s).digest("hex");

const h = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

function parseCookies(req) {
  const header = req.headers.cookie;
  if (!header) return {};
  const out = {};
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function sessionCookie(token, maxAgeSeconds) {
  const parts = [
    `${COOKIE_NAME}=${encodeURIComponent(token)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${maxAgeSeconds}`,
  ];
  if (config.authCookieSecure) parts.push("Secure");
  return parts.join("; ");
}

function clearCookie() {
  return `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;
}

async function findSession(db, token) {
  if (!token) return null;
  const rows = await db
    .select({ session: schema.authSessions, customer: schema.customers })
    .from(schema.authSessions)
    .innerJoin(schema.customers, eq(schema.authSessions.customerId, schema.customers.id))
    .where(
      and(
        eq(schema.authSessions.tokenHash, SHA256(token)),
        gt(schema.authSessions.expiresAt, new Date()),
        isNull(schema.authSessions.revokedAt)
      )
    )
    .limit(1);
  return rows[0] ?? null;
}

export function requireCustomer(db) {
  return h(async (req, res, next) => {
    const found = await findSession(db, parseCookies(req)[COOKIE_NAME]);
    if (!found) {
      return res.status(401).json({ ok: false, error: "authentication required" });
    }
    req.customer = found.customer;
    req.session = found.session;
    next();
  });
}

export function createAuthRouter({ db } = {}) {
  const router = Router();
  const ttlMs = config.authSessionTtlHours * 60 * 60 * 1000;

  const dbRequired = (_req, res, next) =>
    db ? next() : res.status(503).json({ ok: false, error: "authentication is not configured" });

  // GET /auth/nonce — issue a fresh single-use SIWE nonce.
  router.get("/nonce", dbRequired, h(async (_req, res) => {
    const nonce = crypto.randomBytes(24).toString("hex");
    const expiresAt = new Date(Date.now() + NONCE_TTL_MS);
    await db.insert(schema.authNonces).values({ nonce, expiresAt });
    res.json({ ok: true, nonce, expiresAt: expiresAt.toISOString() });
  }));

  // POST /auth/verify — { message, signature } -> session cookie + customer.
  router.post("/verify", dbRequired, h(async (req, res) => {
    const { message, signature } = req.body ?? {};
    if (typeof message !== "string" || typeof signature !== "string" || !signature) {
      return res.status(400).json({ ok: false, error: "message and signature are required" });
    }

    let siwe;
    try {
      siwe = new SiweMessage(message);
    } catch {
      return res.status(400).json({ ok: false, error: "malformed SIWE message" });
    }

    // Nonce must exist and be unexpired (single-use enforced below).
    const [nonceRow] = await db
      .select()
      .from(schema.authNonces)
      .where(eq(schema.authNonces.nonce, siwe.nonce))
      .limit(1);
    if (!nonceRow || nonceRow.expiresAt <= new Date()) {
      return res.status(401).json({ ok: false, error: "invalid or expired nonce" });
    }

    // Library-verified: EIP-191 signature, domain, nonce match, expiration.
    let verification;
    try {
      verification = await siwe.verify({
        signature,
        domain: config.siweDomain,
        nonce: siwe.nonce,
        time: new Date().toISOString(),
      });
    } catch {
      return res.status(401).json({ ok: false, error: "signature verification failed" });
    }
    if (!verification?.success) {
      return res.status(401).json({ ok: false, error: "signature verification failed" });
    }

    // Fields the library does not pin: URI and chain ID must match config.
    if (siwe.uri !== config.siweUri) {
      return res.status(401).json({ ok: false, error: "SIWE uri mismatch" });
    }
    if (Number(siwe.chainId) !== config.siweChainId) {
      return res.status(401).json({ ok: false, error: "SIWE chainId mismatch" });
    }

    // All checks passed — consume the nonce so it cannot be reused.
    await db.delete(schema.authNonces).where(eq(schema.authNonces.nonce, siwe.nonce));

    // Find or create the customer; wallet is canonicalized before storage.
    const wallet = normalizeWalletAddress(siwe.address);
    await db
      .insert(schema.customers)
      .values({ walletAddress: wallet })
      .onConflictDoNothing({ target: schema.customers.walletAddress });
    const [customer] = await db
      .select()
      .from(schema.customers)
      .where(eq(schema.customers.walletAddress, wallet))
      .limit(1);

    // New session: random token, only its hash is persisted.
    const token = crypto.randomBytes(32).toString("base64url");
    const expiresAt = new Date(Date.now() + ttlMs);
    await db.insert(schema.authSessions).values({
      customerId: customer.id,
      tokenHash: SHA256(token),
      expiresAt,
    });

    res.setHeader("Set-Cookie", sessionCookie(token, Math.floor(ttlMs / 1000)));
    res.json({
      ok: true,
      customer: { id: customer.id, walletAddress: customer.walletAddress, createdAt: customer.createdAt },
      expiresAt: expiresAt.toISOString(),
    });
  }));

  // GET /auth/me — current customer (requires session cookie).
  router.get("/me", dbRequired, requireCustomer(db), h(async (req, res) => {
    res.json({
      ok: true,
      customer: {
        id: req.customer.id,
        walletAddress: req.customer.walletAddress,
        createdAt: req.customer.createdAt,
      },
    });
  }));

  // POST /auth/logout — revoke the session and clear the cookie.
  router.post("/logout", dbRequired, h(async (req, res) => {
    const token = parseCookies(req)[COOKIE_NAME];
    if (token) {
      await db
        .update(schema.authSessions)
        .set({ revokedAt: new Date() })
        .where(eq(schema.authSessions.tokenHash, SHA256(token)));
    }
    res.setHeader("Set-Cookie", clearCookie());
    res.json({ ok: true });
  }));

  return router;
}
