import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { SiweMessage } from "siwe";
import { eq, inArray } from "drizzle-orm";

process.env.PORT = "4104";
process.env.ANALYTICS_TIMEOUT_MS = "400";
process.env.SELF_AGENT_NETWORK = "testnet";
process.env.SIWE_DOMAIN = "localhost:4100";
process.env.SIWE_URI = "http://localhost:4100";
process.env.SIWE_CHAIN_ID = "11142220";
process.env.SELF_SESSION_ENCRYPTION_KEY = "cd".repeat(32);

const { config: appConfig } = await import("../src/config.js");
const { RegistrationProviderError } = await import("../src/registration.js");
const hasDb = Boolean(appConfig.databaseUrl);

let handle;
let server;
let baseUrl;
const createdCustomerIds = [];

// ── Fake Self registration provider ─────────────────────────────────────────
// Simulates the Self REST API: sessions keyed by rotating bearer token.
// Tests drive stage transitions via complete()/fail()/expire() on the token
// returned by the most recent start() (tracked as `lastToken`).
function makeFakeProvider() {
  const sessions = new Map(); // token -> session state
  let counter = 0;
  const next = { agentAddress: null, agentId: null }; // override for next start()

  const addr = (n) => `0x${n.toString(16).padStart(40, "0")}`;

  return {
    sessions,
    lastToken: null,
    /** Force the NEXT started session to complete with these values. */
    presetCompletion({ agentAddress, agentId }) {
      next.agentAddress = agentAddress;
      next.agentId = agentId;
    },
    /** Mark a session (by token) to report `stage` on next poll. */
    setStage(token, stage, extra = {}) {
      const s = sessions.get(token);
      if (s) Object.assign(s, { stage, ...extra });
    },
    async start({ humanAddress }) {
      counter += 1;
      const token = `fake-tok-${counter}`;
      const agentAddress = next.agentAddress ?? addr(0xa0 + counter);
      const agentId = next.agentId ?? 9000 + counter;
      next.agentAddress = null;
      next.agentId = null;
      sessions.set(token, {
        stage: "awaiting_human",
        agentId: null,
        agentAddress,
        presetAgentId: agentId,
        humanAddress,
        proofExpiresAt: null,
      });
      this.lastToken = token;
      return {
        sessionToken: token,
        stage: "awaiting_human",
        deepLink: "self://verify?x=1",
        scanUrl: "https://self.xyz/qr.png",
        agentAddress,
        expiresAt: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
        humanInstructions: ["Scan the QR code"],
      };
    },
    async poll({ sessionToken }) {
      const s = sessions.get(sessionToken);
      if (!s) throw new Error("unknown session token");
      const newToken = `${sessionToken}-r${++counter}`;
      sessions.delete(sessionToken);
      sessions.set(newToken, s);
      this.lastToken = newToken;
      const stage = s.stage === "awaiting_human" ? "awaiting_human" : s.stage;
      return {
        stage,
        sessionToken: newToken,
        agentId: s.agentId ?? undefined,
        agentAddress: s.agentAddress,
        proofExpiresAt: s.proofExpiresAt,
      };
    },
    async verifyCompletion({ agentId, agentAddress }) {
      return { agentId, agentAddress, proofExpiresAt: null };
    },
    exportCalls: [],
    exportErrorStatus: null,
    async exportKey({ sessionToken }) {
      if (this.exportErrorStatus) {
        const status = this.exportErrorStatus;
        this.exportErrorStatus = null;
        throw new RegistrationProviderError("provider export failed", status);
      }
      const s = sessions.get(sessionToken);
      if (!s) {
        throw new RegistrationProviderError("unknown session token", 401);
      }
      if (s.stage !== "completed") {
        throw new RegistrationProviderError("registration is not completed", 409);
      }
      this.exportCalls.push(sessionToken);
      return s.exportedKey ?? `0x${"ab".repeat(32)}`;
    },
  };
}

// ── SIWE helpers (same flow as auth.test.js) ────────────────────────────────
function cookieFrom(res) {
  const m = (res.headers.get("set-cookie") || "").match(/vd_session=([^;]+)/);
  return m ? `vd_session=${m[1]}` : null;
}

async function login() {
  const account = privateKeyToAccount(generatePrivateKey());
  const nr = await fetch(`${baseUrl}/auth/nonce`);
  const { nonce } = await nr.json();
  const siwe = new SiweMessage({
    domain: "localhost:4100",
    address: account.address,
    statement: "Sign in to VerifiedData",
    uri: "http://localhost:4100",
    version: "1",
    chainId: 11142220,
    nonce,
    issuedAt: new Date().toISOString(),
  });
  const message = siwe.prepareMessage();
  const signature = await account.signMessage({ message });
  const res = await fetch(`${baseUrl}/auth/verify`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ message, signature }),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  createdCustomerIds.push(body.customer.id);
  return { cookie: cookieFrom(res), customer: body.customer, account };
}

const authed = (cookie, path, init = {}) =>
  fetch(`${baseUrl}${path}`, {
    ...init,
    headers: { cookie, "content-type": "application/json", ...(init.headers || {}) },
  });

let fake;

before(async () => {
  if (!hasDb) return;
  const { createDb } = await import("../src/db/index.js");
  handle = createDb();
  fake = makeFakeProvider();
  const { createApp } = await import("../src/server.js");
  const agentAuth = (_req, _res, next) => next();
  const app = createApp({ agentAuth, db: handle.db, registration: fake });
  await new Promise((r) => {
    server = app.listen(0, "127.0.0.1", r);
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (createdCustomerIds.length && handle) {
    const { schema } = await import("../src/db/index.js");
    await handle.db.delete(schema.agents).where(inArray(schema.agents.customerId, createdCustomerIds));
    await handle.db
      .delete(schema.registrationSessions)
      .where(inArray(schema.registrationSessions.customerId, createdCustomerIds));
    await handle.db.delete(schema.authSessions).where(inArray(schema.authSessions.customerId, createdCustomerIds));
    await handle.db.delete(schema.customers).where(inArray(schema.customers.id, createdCustomerIds));
  }
  if (server) await new Promise((r) => server.close(r));
  if (handle) await handle.close();
});

const dbTest = { skip: !hasDb };

test("unauthenticated requests to /agents are rejected", dbTest, async () => {
  assert.equal((await fetch(`${baseUrl}/agents`)).status, 401);
  assert.equal(
    (await fetch(`${baseUrl}/agents/registration/start`, { method: "POST" })).status,
    401
  );
});

test("customer can start registration; pending session returned", dbTest, async () => {
  const { cookie, customer } = await login();
  const res = await authed(cookie, "/agents/registration/start", { method: "POST" });
  assert.equal(res.status, 201, await res.clone().text());
  const body = await res.json();
  assert.equal(body.registration.status, "pending");
  assert.equal(body.registration.deepLink, "self://verify?x=1");
  assert.ok(body.registration.id);
  assert.ok(!JSON.stringify(body).includes("fake-tok"), "session token must not leak");

  // second attempt while pending -> 409
  const res2 = await authed(cookie, "/agents/registration/start", { method: "POST" });
  assert.equal(res2.status, 409);
});

test("concurrent starts cannot create two pending sessions", dbTest, async () => {
  const { cookie } = await login();
  const [r1, r2] = await Promise.all([
    authed(cookie, "/agents/registration/start", { method: "POST" }),
    authed(cookie, "/agents/registration/start", { method: "POST" }),
  ]);
  const codes = [r1.status, r2.status].sort();
  assert.deepEqual(codes, [201, 409]);
});

test("completed registration creates agent owned by initiator", dbTest, async () => {
  const { cookie, customer } = await login();
  const start = await authed(cookie, "/agents/registration/start", { method: "POST" });
  const { registration } = await start.json();

  // human completes verification in the Self app -> next poll reports completed
  for (const sess of fake.sessions.values()) {
    if (sess.agentAddress === registration.agentAddress) {
      sess.stage = "completed";
      sess.agentId = sess.presetAgentId;
    }
  }

  const status = await authed(cookie, `/agents/registration/${registration.id}`);
  assert.equal(status.status, 200);
  const body = await status.json();
  assert.equal(body.registration.status, "completed");
  assert.ok(body.agent, "agent should be returned on completion");
  assert.equal(body.agent.agentId > 0, true);
  assert.equal(body.agent.humanAddress, customer.walletAddress.toLowerCase());

  // GET /agents now returns it; GET /agents/:id too
  const list = await authed(cookie, "/agents");
  const listBody = await list.json();
  assert.equal(listBody.agent.id, body.agent.id);
  assert.equal(listBody.keyRecovery.registrationId, registration.id);
  assert.ok(listBody.keyRecovery.completedAt);
  const one = await authed(cookie, `/agents/${body.agent.id}`);
  assert.equal(one.status, 200);

  // cannot start a second registration now that an agent exists
  const again = await authed(cookie, "/agents/registration/start", { method: "POST" });
  assert.equal(again.status, 409);
});

test("customer B cannot see customer A's agent or registration", dbTest, async () => {
  const a = await login();
  const b = await login();

  const start = await authed(a.cookie, "/agents/registration/start", { method: "POST" });
  const { registration } = await start.json();

  // B cannot read A's pending registration
  const r = await authed(b.cookie, `/agents/registration/${registration.id}`);
  assert.equal(r.status, 404);

  // complete A's registration
  for (const sess of fake.sessions.values()) {
    if (sess.agentAddress === registration.agentAddress) {
      sess.stage = "completed";
      sess.agentId = sess.presetAgentId;
    }
  }
  const done = await authed(a.cookie, `/agents/registration/${registration.id}`);
  const { agent } = await done.json();
  assert.ok(agent);

  // B cannot read A's agent by id
  const r2 = await authed(b.cookie, `/agents/${agent.id}`);
  assert.equal(r2.status, 404);
  // B's own agent list is empty
  const r3 = await authed(b.cookie, "/agents");
  assert.equal((await r3.json()).agent, null);
});

test("an agent cannot be assigned to two customers", dbTest, async () => {
  const a = await login();
  const b = await login();

  // A registers and completes an agent
  const aStart = await authed(a.cookie, "/agents/registration/start", { method: "POST" });
  const { registration: aReg } = await aStart.json();
  for (const sess of fake.sessions.values()) {
    if (sess.agentAddress === aReg.agentAddress) {
      sess.stage = "completed";
      sess.agentId = sess.presetAgentId;
    }
  }
  const aDone = await authed(a.cookie, `/agents/registration/${aReg.id}`);
  const { agent: aAgent } = await aDone.json();
  assert.ok(aAgent);

  // B's registration completes claiming A's agentId + agentAddress
  fake.presetCompletion({ agentAddress: aAgent.agentAddress, agentId: aAgent.agentId });
  const bStart = await authed(b.cookie, "/agents/registration/start", { method: "POST" });
  assert.equal(bStart.status, 201);
  const { registration: bReg } = await bStart.json();
  // preset address is mixed into B's session by matching agentAddress
  for (const sess of fake.sessions.values()) {
    if (sess.agentAddress === aAgent.agentAddress && sess.humanAddress === b.customer.walletAddress.toLowerCase()) {
      sess.stage = "completed";
      sess.agentId = aAgent.agentId;
    }
  }
  const bDone = await authed(b.cookie, `/agents/registration/${bReg.id}`);
  assert.equal(bDone.status, 409, "reassigning a taken agent must be rejected");

  const bAgents = await authed(b.cookie, "/agents");
  assert.equal((await bAgents.json()).agent, null, "B must not own an agent");
});

test("session tokens are stored encrypted and decrypted only for polling", dbTest, async () => {
  const { schema } = await import("../src/db/index.js");
  const { decryptToken, isEncryptedToken } = await import("../src/sessionEncryption.js");
  const { eq } = await import("drizzle-orm");

  const { cookie, customer } = await login();
  const start = await authed(cookie, "/agents/registration/start", { method: "POST" });
  const { registration } = await start.json();

  // token at rest must be ciphertext, never the plaintext Self token
  const [row] = await handle.db
    .select()
    .from(schema.registrationSessions)
    .where(eq(schema.registrationSessions.id, registration.id));
  assert.ok(isEncryptedToken(row.selfSessionToken), "stored token must be enc:v1 ciphertext");
  assert.ok(!row.selfSessionToken.includes("fake-tok"), "plaintext token must not be stored");

  // a non-terminal poll rotates the token; stored value must remain encrypted
  // and decrypt back to exactly what the provider handed us.
  const status = await authed(cookie, `/agents/registration/${registration.id}`);
  assert.equal(status.status, 200);
  const [row2] = await handle.db
    .select()
    .from(schema.registrationSessions)
    .where(eq(schema.registrationSessions.id, registration.id));
  assert.ok(isEncryptedToken(row2.selfSessionToken));
  assert.equal(decryptToken(row2.selfSessionToken), fake.lastToken);
  assert.notEqual(row2.selfSessionToken, row.selfSessionToken, "rotation must re-encrypt with fresh IV");
});

test("failed session frees the customer to retry", dbTest, async () => {
  const { cookie } = await login();
  const start = await authed(cookie, "/agents/registration/start", { method: "POST" });
  const { registration } = await start.json();

  for (const sess of fake.sessions.values()) {
    if (sess.agentAddress === registration.agentAddress) sess.stage = "failed";
  }
  const status = await authed(cookie, `/agents/registration/${registration.id}`);
  assert.equal((await status.json()).registration.status, "failed");

  // retry allowed
  const retry = await authed(cookie, "/agents/registration/start", { method: "POST" });
  assert.equal(retry.status, 201);
});

test("export requires auth, ownership, and a completed session", dbTest, async () => {
  const a = await login();
  const b = await login();

  // unauthenticated -> 401
  assert.equal(
    (await fetch(`${baseUrl}/agents/registration/whatever/export`, { method: "POST" })).status,
    401
  );

  const start = await authed(a.cookie, "/agents/registration/start", { method: "POST" });
  const { registration } = await start.json();

  // pending session -> 409
  const pending = await authed(a.cookie, `/agents/registration/${registration.id}/export`, { method: "POST" });
  assert.equal(pending.status, 409);

  // other customer -> 404 (no existence leak)
  const foreign = await authed(b.cookie, `/agents/registration/${registration.id}/export`, { method: "POST" });
  assert.equal(foreign.status, 404);
});

test("completed registration exports key with the latest rotated token", dbTest, async () => {
  const { cookie } = await login();
  const start = await authed(cookie, "/agents/registration/start", { method: "POST" });
  const { registration } = await start.json();

  for (const sess of fake.sessions.values()) {
    if (sess.agentAddress === registration.agentAddress) {
      sess.stage = "completed";
      sess.agentId = sess.presetAgentId;
    }
  }
  const status = await authed(cookie, `/agents/registration/${registration.id}`);
  assert.equal((await status.json()).registration.status, "completed");

  // the completing poll rotated the token; the stored (encrypted) token must
  // now decrypt to exactly that latest token — export depends on it.
  const { schema } = await import("../src/db/index.js");
  const { decryptToken } = await import("../src/sessionEncryption.js");
  const { eq } = await import("drizzle-orm");
  const [row] = await handle.db
    .select()
    .from(schema.registrationSessions)
    .where(eq(schema.registrationSessions.id, registration.id));
  assert.equal(decryptToken(row.selfSessionToken), fake.lastToken);

  fake.exportCalls.length = 0;
  const res = await authed(cookie, `/agents/registration/${registration.id}/export`, { method: "POST" });
  assert.equal(res.status, 200, await res.clone().text());
  const body = await res.json();
  assert.match(body.privateKey, /^0x[0-9a-fA-F]{64}$/);
  assert.equal(fake.exportCalls.length, 1);
  assert.equal(fake.exportCalls[0], fake.lastToken, "export must use the latest rotated token");
  assert.ok(!JSON.stringify(body).includes("fake-tok"), "session token must not leak in response");

  // repeat export inside the window returns the same key (Self semantics)
  const again = await authed(cookie, `/agents/registration/${registration.id}/export`, { method: "POST" });
  assert.equal(again.status, 200);
  assert.equal((await again.json()).privateKey, body.privateKey);
});

test("export maps Self's expired-window response to 410", dbTest, async () => {
  const { cookie } = await login();
  const start = await authed(cookie, "/agents/registration/start", { method: "POST" });
  const { registration } = await start.json();

  for (const sess of fake.sessions.values()) {
    if (sess.agentAddress === registration.agentAddress) {
      sess.stage = "completed";
      sess.agentId = sess.presetAgentId;
    }
  }
  const status = await authed(cookie, `/agents/registration/${registration.id}`);
  assert.equal((await status.json()).registration.status, "completed");

  fake.exportErrorStatus = 410;
  const res = await authed(cookie, `/agents/registration/${registration.id}/export`, { method: "POST" });
  assert.equal(res.status, 410);
  const body = await res.json();
  assert.match(body.error, /export window has expired/i);
  assert.ok(!JSON.stringify(body).includes("fake-tok"), "session token must not leak");
});

test("ed25519 registration mode and challenge endpoint are gone", dbTest, async () => {
  const { cookie } = await login();

  // The ed25519 challenge endpoint no longer exists.
  const challenge = await authed(cookie, "/agents/registration/ed25519-challenge", {
    method: "POST",
    body: JSON.stringify({ pubkey: "ab".repeat(32) }),
  });
  assert.equal(challenge.status, 404);

  // ed25519-linked is rejected; only "linked" is accepted.
  const start = await authed(cookie, "/agents/registration/start", {
    method: "POST",
    body: JSON.stringify({
      mode: "ed25519-linked",
      ed25519Pubkey: "ab".repeat(32),
      ed25519Signature: "cd".repeat(64),
    }),
  });
  assert.equal(start.status, 400);
  const bogus = await authed(cookie, "/agents/registration/start", {
    method: "POST",
    body: JSON.stringify({ mode: "bogus" }),
  });
  assert.equal(bogus.status, 400);
});

test("legacy ed25519 agent records are preserved but cannot export a key", dbTest, async () => {
  const { schema } = await import("../src/db/index.js");
  const { encryptToken } = await import("../src/sessionEncryption.js");

  const { cookie, customer } = await login();
  const agentAddress = `0x${"ed".repeat(20)}`;
  const pubkey = "ab".repeat(32);

  // Seed a pre-EVM-only ed25519 agent + its completed session directly,
  // exactly as finalizeSession would have written them.
  const [session] = await handle.db
    .insert(schema.registrationSessions)
    .values({
      customerId: customer.id,
      selfSessionToken: encryptToken("legacy-session-token"),
      status: "completed",
      agentAddress,
      agentPubkey: pubkey,
      expiresAt: new Date(Date.now() + 60_000),
    })
    .returning();
  await handle.db.insert(schema.agents).values({
    customerId: customer.id,
    agentId: 424242,
    agentAddress,
    humanAddress: customer.walletAddress,
    network: "testnet",
    keyType: "ed25519",
    agentKey: pubkey,
    status: "registered",
  });

  // The record is returned intact — existing identity data is not broken.
  const list = await authed(cookie, "/agents");
  const listBody = await list.json();
  assert.equal(listBody.agent.keyType, "ed25519");
  assert.equal(listBody.agent.agentKey, pubkey);
  assert.equal(listBody.keyRecovery, null);

  // ...but Self export is still refused for ed25519 agents.
  const res = await authed(cookie, `/agents/registration/${session.id}/export`, { method: "POST" });
  assert.equal(res.status, 400);
});
