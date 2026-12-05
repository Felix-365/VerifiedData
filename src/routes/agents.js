import { Router } from "express";
import { eq, and, lt, desc, isNull } from "drizzle-orm";
import { config } from "../config.js";
import { schema, normalizeWalletAddress } from "../db/index.js";
import { requireCustomer } from "./auth.js";
import { RegistrationProviderError } from "../registration.js";
import { PUBKEY_RE, SIGNATURE_RE } from "../ed25519.js";
import { encryptToken, decryptToken, SessionEncryptionError } from "../sessionEncryption.js";

/**
 * Customer-owned Self Agent registration (ONE customer -> ONE agent).
 *
 * Identity rules:
 *   - customerId always comes from the SIWE session (req.customer), never the body.
 *   - humanAddress always comes from the customer row, never the client.
 *   - selfSessionToken is a server-side secret: stored in Postgres, never
 *     returned in any response.
 *
 * Requires db + a registration provider (Self REST API wrapper). Tests inject
 * a fake provider; the real one is created in server.js.
 */

const h = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

const TERMINAL_SELF_STAGES = new Set(["completed", "failed", "expired"]);

// Encryption failures (missing key, tampered data) must fail safe — never
// fall back to plaintext, never leak token material in the error.
function encryptionUnavailable(res) {
  return res.status(503).json({ ok: false, error: "registration session encryption is unavailable" });
}

function isUniqueViolation(err) {
  return err?.code === "23505" || err?.cause?.code === "23505";
}

function sessionDto(row) {
  return {
    id: row.id,
    status: row.status,
    stage: row.status, // lifecycle status; Self's raw stage is internal
    deepLink: row.deepLink,
    scanUrl: row.scanUrl,
    agentAddress: row.agentAddress,
    expiresAt: row.expiresAt,
    createdAt: row.createdAt,
  };
}

function agentDto(row) {
  return {
    id: row.id,
    agentId: row.agentId,
    agentAddress: row.agentAddress,
    humanAddress: row.humanAddress,
    network: row.network,
    keyType: row.keyType,
    agentKey: row.agentKey,
    status: row.status,
    registeredAt: row.registeredAt,
    proofExpiresAt: row.proofExpiresAt,
    createdAt: row.createdAt,
  };
}

export function createAgentsRouter({ db, registration } = {}) {
  const router = Router();

  const dbRequired = (_req, res, next) =>
    db && registration
      ? next()
      : res.status(503).json({ ok: false, error: "agent registration is not configured" });

  const auth = [dbRequired, requireCustomer(db)];

  async function findAgent(customerId) {
    const [row] = await db
      .select()
      .from(schema.agents)
      .where(eq(schema.agents.customerId, customerId))
      .limit(1);
    return row ?? null;
  }

  async function findPendingSession(customerId) {
    const [row] = await db
      .select()
      .from(schema.registrationSessions)
      .where(
        and(
          eq(schema.registrationSessions.customerId, customerId),
          eq(schema.registrationSessions.status, "pending")
        )
      )
      .limit(1);
    return row ?? null;
  }

  // The registration session that produced a linked EVM agent. Returned to
  // the owner so the UI can offer Self key recovery after a page refresh —
  // the session id is not secret, but the token inside the row never is.
  async function findKeyRecovery(customerId) {
    const [row] = await db
      .select({
        id: schema.registrationSessions.id,
        updatedAt: schema.registrationSessions.updatedAt,
      })
      .from(schema.registrationSessions)
      .where(
        and(
          eq(schema.registrationSessions.customerId, customerId),
          eq(schema.registrationSessions.status, "completed"),
          isNull(schema.registrationSessions.agentPubkey)
        )
      )
      .orderBy(desc(schema.registrationSessions.updatedAt))
      .limit(1);
    return row ? { registrationId: row.id, completedAt: row.updatedAt.toISOString() } : null;
  }

  /**
   * Finalize a completed Self session: verify with the provider, then record
   * the agent against the customer — atomically, guarded by unique constraints.
   */
  async function finalizeSession(sessionRow, customer, poll) {
    const agentAddress = normalizeWalletAddress(poll.agentAddress ?? sessionRow.agentAddress);
    const agentId = Number(poll.agentId);
    if (!Number.isInteger(agentId) || agentId <= 0) {
      throw new RegistrationProviderError("completion missing agentId", 502);
    }
    const verified = await registration.verifyCompletion({ agentId, agentAddress });

    try {
      await db.transaction(async (tx) => {
        await tx.insert(schema.agents).values({
          customerId: customer.id,
          agentId: verified.agentId,
          agentAddress: normalizeWalletAddress(verified.agentAddress),
          humanAddress: customer.walletAddress,
          network: config.selfAgentNetwork,
          keyType: sessionRow.agentPubkey ? "ed25519" : "secp256k1",
          agentKey: sessionRow.agentPubkey ?? null,
          proofExpiresAt: verified.proofExpiresAt ? new Date(verified.proofExpiresAt) : null,
        });
        await tx
          .update(schema.registrationSessions)
          .set({ status: "completed", updatedAt: new Date() })
          .where(eq(schema.registrationSessions.id, sessionRow.id));
      });
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
      // Agent id/address may already belong to another customer — never
      // reassign. If it's this customer's own agent, treat as idempotent.
      const existing = await findAgent(customer.id);
      if (existing && existing.agentId === verified.agentId) return existing;
      await db
        .update(schema.registrationSessions)
        .set({ status: "failed", updatedAt: new Date() })
        .where(eq(schema.registrationSessions.id, sessionRow.id));
      const conflict = new Error("agent is already registered to another customer");
      conflict.status = 409;
      throw conflict;
    }
    return findAgent(customer.id);
  }

  // GET /agents — the authenticated customer's agent, if any.
  router.get("/", ...auth, h(async (req, res) => {
    const agent = await findAgent(req.customer.id);
    const keyRecovery =
      agent?.keyType === "secp256k1" ? await findKeyRecovery(req.customer.id) : null;
    res.json({
      ok: true,
      agent: agent ? agentDto(agent) : null,
      keyRecovery,
    });
  }));

  // POST /agents/registration/ed25519-challenge — step 1 of customer-controlled
  // Ed25519 registration. The customer signs the returned challengeHash locally;
  // the private key never leaves their machine. Only the PUBLIC key is sent.
  router.post("/registration/ed25519-challenge", ...auth, h(async (req, res) => {
    const body = req.body ?? {};
    if (Object.keys(body).some((k) => /private|secret/i.test(k))) {
      return res.status(400).json({ ok: false, error: "private key material is not accepted" });
    }
    const pubkey = String(body.pubkey ?? "").trim();
    if (!PUBKEY_RE.test(pubkey)) {
      return res.status(400).json({ ok: false, error: "pubkey must be 64 hex chars (no 0x)" });
    }
    try {
      const challenge = await registration.getEd25519Challenge({
        pubkey,
        humanAddress: req.customer.walletAddress,
      });
      res.json({ ok: true, challengeHash: challenge.challengeHash, nonce: challenge.nonce });
    } catch (err) {
      if (err instanceof RegistrationProviderError) {
        return res.status(502).json({ ok: false, error: "challenge service unavailable" });
      }
      throw err;
    }
  }));

  // POST /agents/registration/start — begin linked Self registration.
  // mode "linked" (default): Self generates the EVM agent key.
  // mode "ed25519-linked": customer supplies pubkey + challenge signature;
  // the agent private key never reaches this server.
  router.post("/registration/start", ...auth, h(async (req, res) => {
    if (await findAgent(req.customer.id)) {
      return res.status(409).json({ ok: false, error: "customer already has a registered agent" });
    }

    const body = req.body ?? {};
    if (Object.keys(body).some((k) => /private|secret/i.test(k))) {
      return res.status(400).json({ ok: false, error: "private key material is not accepted" });
    }
    const mode = body.mode ?? "linked";
    if (mode !== "linked" && mode !== "ed25519-linked") {
      return res.status(400).json({ ok: false, error: "mode must be 'linked' or 'ed25519-linked'" });
    }
    let agentPubkey = null;
    if (mode === "ed25519-linked") {
      const pubkey = String(body.ed25519Pubkey ?? "").trim();
      const signature = String(body.ed25519Signature ?? "").trim();
      if (!PUBKEY_RE.test(pubkey) || !SIGNATURE_RE.test(signature)) {
        return res.status(400).json({
          ok: false,
          error: "ed25519-linked requires ed25519Pubkey (64 hex) and ed25519Signature (128 hex)",
        });
      }
      agentPubkey = pubkey.toLowerCase();
    }

    // Expire stale pending rows, then rely on the partial unique index for
    // the one-pending-per-customer guarantee (race-safe at the DB level).
    await db
      .update(schema.registrationSessions)
      .set({ status: "expired", updatedAt: new Date() })
      .where(
        and(
          eq(schema.registrationSessions.customerId, req.customer.id),
          eq(schema.registrationSessions.status, "pending"),
          lt(schema.registrationSessions.expiresAt, new Date())
        )
      );
    const pending = await findPendingSession(req.customer.id);
    if (pending) {
      return res.status(409).json({
        ok: false,
        error: "registration already in progress",
        registration: sessionDto(pending),
      });
    }

    // Fail fast BEFORE calling Self: without the encryption key we could not
    // persist the session token, and a provider call would orphan a live
    // Self registration session.
    if (!config.selfSessionEncryptionKey) return encryptionUnavailable(res);

    let started;
    try {
      started = agentPubkey
        ? await registration.startEd25519({
            humanAddress: req.customer.walletAddress,
            pubkey: agentPubkey,
            signature: String(body.ed25519Signature).trim(),
          })
        : await registration.start({ humanAddress: req.customer.walletAddress });
    } catch (err) {
      const status = err instanceof RegistrationProviderError && err.status === 409 ? 409 : 502;
      return res.status(status).json({ ok: false, error: "registration provider rejected the request" });
    }

    const expiresAt = new Date(started.expiresAt);
    let encryptedToken;
    try {
      encryptedToken = encryptToken(started.sessionToken);
    } catch (err) {
      if (err instanceof SessionEncryptionError) return encryptionUnavailable(res);
      throw err;
    }
    let row;
    try {
      [row] = await db
        .insert(schema.registrationSessions)
        .values({
          customerId: req.customer.id,
          selfSessionToken: encryptedToken,
          status: "pending",
          deepLink: started.deepLink ?? null,
          scanUrl: started.scanUrl ?? null,
          agentAddress: started.agentAddress ? normalizeWalletAddress(started.agentAddress) : null,
          agentPubkey,
          expiresAt,
        })
        .returning();
    } catch (err) {
      if (isUniqueViolation(err)) {
        return res.status(409).json({ ok: false, error: "registration already in progress" });
      }
      throw err;
    }

    res.status(201).json({
      ok: true,
      registration: {
        ...sessionDto(row),
        expiresAt: expiresAt.toISOString(),
        humanInstructions: started.humanInstructions,
      },
    });
  }));

  // GET /agents/registration/:id — status; polls Self once while pending.
  router.get("/registration/:id", ...auth, h(async (req, res) => {
    const [row] = await db
      .select()
      .from(schema.registrationSessions)
      .where(
        and(
          eq(schema.registrationSessions.id, req.params.id),
          eq(schema.registrationSessions.customerId, req.customer.id)
        )
      )
      .limit(1);
    if (!row) return res.status(404).json({ ok: false, error: "registration not found" });

    let current = row;
    if (row.status === "pending") {
      if (row.expiresAt <= new Date()) {
        await db
          .update(schema.registrationSessions)
          .set({ status: "expired", updatedAt: new Date() })
          .where(eq(schema.registrationSessions.id, row.id));
        current = { ...row, status: "expired" };
      } else {
        let poll;
        try {
          // Decrypt in memory only for the duration of the Self API call.
          const plainToken = decryptToken(row.selfSessionToken);
          poll = await registration.poll({ sessionToken: plainToken });
        } catch (err) {
          if (err instanceof SessionEncryptionError) return encryptionUnavailable(res);
          if (err instanceof RegistrationProviderError) {
            return res.status(502).json({ ok: false, error: "registration status unavailable" });
          }
          throw err;
        }

        if (TERMINAL_SELF_STAGES.has(poll.stage)) {
          if (poll.stage === "completed") {
            // Persist the rotated token from the completing poll BEFORE
            // finalizing: Self invalidates older tokens, and key export
            // (plus any finalize retry) requires the latest one.
            if (poll.sessionToken) {
              try {
                await db
                  .update(schema.registrationSessions)
                  .set({ selfSessionToken: encryptToken(poll.sessionToken), updatedAt: new Date() })
                  .where(eq(schema.registrationSessions.id, row.id));
              } catch (err) {
                if (err instanceof SessionEncryptionError) return encryptionUnavailable(res);
                throw err;
              }
            }
            try {
              const agent = await finalizeSession(row, req.customer, poll);
              const [fresh] = await db
                .select()
                .from(schema.registrationSessions)
                .where(eq(schema.registrationSessions.id, row.id))
                .limit(1);
              return res.json({
                ok: true,
                registration: sessionDto(fresh ?? { ...row, status: "completed" }),
                agent: agent ? agentDto(agent) : null,
              });
            } catch (err) {
              if (err?.status === 409) {
                return res.status(409).json({ ok: false, error: err.message });
              }
              if (err instanceof RegistrationProviderError) {
                return res.status(502).json({ ok: false, error: "could not verify completed registration" });
              }
              throw err;
            }
          }
          await db
            .update(schema.registrationSessions)
            .set({ status: poll.stage, updatedAt: new Date() })
            .where(eq(schema.registrationSessions.id, row.id));
          current = { ...row, status: poll.stage };
        } else {
          // Non-terminal: persist the rotated token (re-encrypted, fresh IV).
          try {
            await db
              .update(schema.registrationSessions)
              .set({ selfSessionToken: encryptToken(poll.sessionToken), updatedAt: new Date() })
              .where(eq(schema.registrationSessions.id, row.id));
          } catch (err) {
            if (err instanceof SessionEncryptionError) return encryptionUnavailable(res);
            throw err;
          }
        }
      }
    }

    res.json({ ok: true, registration: sessionDto(current) });
  }));

  // GET /agents/:id — only the authenticated customer's own agent.
  router.get("/:id", ...auth, h(async (req, res) => {
    const [row] = await db
      .select()
      .from(schema.agents)
      .where(and(eq(schema.agents.id, req.params.id), eq(schema.agents.customerId, req.customer.id)))
      .limit(1);
    if (!row) return res.status(404).json({ ok: false, error: "agent not found" });
    res.json({ ok: true, agent: agentDto(row) });
  }));

  // POST /agents/registration/:id/export — retrieve the generated agent
  // private key for a COMPLETED EVM-mode registration (linked etc.).
  // The key is returned once in this response and nowhere else: it is never
  // logged, never persisted server-side, and only the session owner can ask.
  // Self itself limits export to ~30 minutes after completion and allows
  // repeats inside that window — we add no extra one-time semantics.
  router.post("/registration/:id/export", ...auth, h(async (req, res) => {
    const [row] = await db
      .select()
      .from(schema.registrationSessions)
      .where(
        and(
          eq(schema.registrationSessions.id, req.params.id),
          eq(schema.registrationSessions.customerId, req.customer.id)
        )
      )
      .limit(1);
    if (!row) return res.status(404).json({ ok: false, error: "registration not found" });
    if (row.status !== "completed") {
      return res.status(409).json({ ok: false, error: "registration is not completed" });
    }
    // Ed25519 sessions have no exportable key — the agent holds its own.
    // The agents row's keyType is authoritative once finalized.
    const [agentRow] = await db
      .select({ keyType: schema.agents.keyType })
      .from(schema.agents)
      .where(eq(schema.agents.customerId, req.customer.id))
      .limit(1);
    if (agentRow?.keyType === "ed25519") {
      return res.status(400).json({ ok: false, error: "ed25519 agents hold their own key — nothing to export" });
    }

    let sessionToken;
    try {
      sessionToken = decryptToken(row.selfSessionToken);
    } catch (err) {
      if (err instanceof SessionEncryptionError) return encryptionUnavailable(res);
      throw err;
    }

    let privateKey;
    try {
      privateKey = await registration.exportKey({ sessionToken });
    } catch (err) {
      if (err instanceof SessionEncryptionError) return encryptionUnavailable(res);
      if (err instanceof RegistrationProviderError) {
        if (err.status === 410) {
          return res.status(410).json({
            ok: false,
            error: "Self key export window has expired",
          });
        }
        // Self's error strings carry no secrets; surface a generic failure.
        return res.status(502).json({ ok: false, error: "key export unavailable" });
      }
      throw err;
    }
    if (typeof privateKey !== "string" || !privateKey) {
      return res.status(502).json({ ok: false, error: "key export unavailable" });
    }
    res.json({ ok: true, privateKey });
  }));

  return router;
}
