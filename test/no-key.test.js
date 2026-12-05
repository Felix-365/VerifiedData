import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { SiweMessage } from "siwe";
import { inArray } from "drizzle-orm";

// NOTE: SELF_SESSION_ENCRYPTION_KEY is deliberately NOT set in this file —
// it verifies that routes not needing token encryption still work, and that
// registration start fails safe (503) without creating an orphan Self session.
process.env.PORT = "4106";
process.env.ANALYTICS_TIMEOUT_MS = "400";
process.env.SELF_AGENT_NETWORK = "testnet";
process.env.SIWE_DOMAIN = "localhost:4100";
process.env.SIWE_URI = "http://localhost:4100";
process.env.SIWE_CHAIN_ID = "11142220";
// Force-empty so a real key in .env cannot leak into this suite (dotenv does
// not override variables that are already set).
process.env.SELF_SESSION_ENCRYPTION_KEY = "";

const { config: appConfig } = await import("../src/config.js");
const hasDb = Boolean(appConfig.databaseUrl);
assert.equal(appConfig.selfSessionEncryptionKey, null, "key must be absent in this suite");

let handle;
let server;
let baseUrl;
const createdCustomerIds = [];
let providerStartCalls = 0;

const fakeProvider = {
  async start() {
    providerStartCalls += 1;
    throw new Error("provider must not be called without encryption key");
  },
  async poll() {
    throw new Error("unreachable");
  },
  async verifyCompletion() {
    throw new Error("unreachable");
  },
};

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
  return { cookie: cookieFrom(res), customer: body.customer };
}

const authed = (cookie, path, init = {}) =>
  fetch(`${baseUrl}${path}`, {
    ...init,
    headers: { cookie, "content-type": "application/json", ...(init.headers || {}) },
  });

before(async () => {
  if (!hasDb) return;
  const { createDb } = await import("../src/db/index.js");
  handle = createDb();
  const { createApp } = await import("../src/server.js");
  const app = createApp({ agentAuth: (_q, _s, n) => n(), db: handle.db, registration: fakeProvider });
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

test("unrelated routes work without the encryption key", dbTest, async () => {
  assert.equal((await fetch(`${baseUrl}/health`)).status, 200);
  const { cookie } = await login();
  const me = await authed(cookie, "/auth/me");
  assert.equal(me.status, 200);
});

test("GET /agents and GET /agents/:id work without the key", dbTest, async () => {
  const { cookie } = await login();
  const list = await authed(cookie, "/agents");
  assert.equal(list.status, 200);
  assert.equal((await list.json()).agent, null);
  const one = await authed(cookie, "/agents/00000000-0000-0000-0000-000000000000");
  assert.equal(one.status, 404); // authenticated but not found — not a 503
});

test("POST /registration/start fails safe (503) and never calls Self", dbTest, async () => {
  const { cookie } = await login();
  const r = await authed(cookie, "/agents/registration/start", { method: "POST", body: "{}" });
  assert.equal(r.status, 503);
  assert.equal(providerStartCalls, 0, "provider must not be invoked without encryption key");
});
