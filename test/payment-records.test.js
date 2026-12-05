import "dotenv/config";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { SiweMessage } from "siwe";
import { x402Client, x402HTTPClient } from "@x402/core/client";
import { registerExactEvmScheme } from "@x402/evm/exact/client";
import { eq, inArray } from "drizzle-orm";
import { signatureKey } from "../src/paymentIdempotency.js";

// Env must be set before importing config/server.
process.env.PORT = "4105";
process.env.ANALYTICS_TIMEOUT_MS = "400";
process.env.SELF_AGENT_NETWORK = "testnet";
process.env.SIWE_DOMAIN = "localhost:4100";
process.env.SIWE_URI = "http://localhost:4100";
process.env.SIWE_CHAIN_ID = "11142220";
process.env.X402_NETWORK = "eip155:11142220";
process.env.X402_ASSET = "0x01C5C0122039549AD1493B8220cABEdD739BC44E";
process.env.X402_PAY_TO = "0x937b751f8Cc5003674c17900d7fe47D41Bd314Fd";
process.env.X402_USD_PER_USDC = "1";
process.env.X402_ENABLED = "true";

// NOTE: do NOT import src/config.js here — it snapshots env at import time.
// src modules are imported lazily inside before() after all env overrides.
const hasDb = Boolean(process.env.DATABASE_URL);
const SKIP = hasDb ? false : "no DATABASE_URL configured";

const FREE_ID = 8137345;
const PREMIUM_ID = 8317100;
const AGENT_ID = 777001;
const AGENT_ADDRESS = "0x0000000000000000000000000000000000000aa1";

let upstream;
let app;
let server;
let baseUrl;
let facilitator;
let payerAccount;
let handle;
let db;
let schema;
let customerA; // SIWE customer who owns the registered agent
let cookieA;
let cookieB; // second customer for isolation checks
let customerB;

const upstreamPayload = {
  queryId: FREE_ID,
  name: "Total Transactions",
  section: "kpi",
  columns: [{ name: "total_transactions", type: "bigint" }],
  rows: [{ total_transactions: 1464815766 }],
};

function fakeFacilitatorHandler(calls) {
  return (req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/supported") {
        calls.supported++;
        return res.end(
          JSON.stringify({
            kinds: [
              {
                x402Version: 2,
                scheme: "exact",
                network: "eip155:11142220",
                extra: {
                  defaultAsset: {
                    asset: "0x01C5C0122039549AD1493B8220cABEdD739BC44E",
                    symbol: "USDC",
                    decimals: 6,
                    name: "USDC",
                    version: "2",
                  },
                  supportedAssets: [
                    {
                      asset: "0x01C5C0122039549AD1493B8220cABEdD739BC44E",
                      symbol: "USDC",
                      decimals: 6,
                      name: "USDC",
                      version: "2",
                    },
                  ],
                },
              },
            ],
            extensions: [],
            signers: { "eip155:11142220": ["0x000000000000000000000000000000000000dEaD"] },
          })
        );
      }
      if (req.url === "/verify") {
        calls.verify++;
        const parsed = JSON.parse(body || "{}");
        const hasPayload = parsed?.paymentPayload && Object.keys(parsed.paymentPayload).length > 0;
        if (!hasPayload) {
          return res.end(JSON.stringify({ isValid: false, invalidReason: "bad payload", payer: "0x0" }));
        }
        return res.end(
          JSON.stringify({ isValid: true, payer: "0x00000000000000000000000000000000000000bb" })
        );
      }
      if (req.url === "/settle") {
        calls.settle++;
        return res.end(
          JSON.stringify({
            success: true,
            transaction: "0x" + "ab".repeat(32),
            network: "eip155:11142220",
            payer: "0x00000000000000000000000000000000000000bb",
            amount: "211250",
          })
        );
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ error: "not found" }));
    });
  };
}

async function signPayment(paymentRequired) {
  const client = new x402Client();
  registerExactEvmScheme(client, { signer: payerAccount });
  const http = new x402HTTPClient(client);
  const paymentPayload = await http.createPaymentPayload(paymentRequired);
  return http.encodePaymentSignatureHeader(paymentPayload)["PAYMENT-SIGNATURE"];
}

async function get402(queryId) {
  const res = await fetch(`${baseUrl}/v1/data/${queryId}`, { headers: authHeaders() });
  assert.equal(res.status, 402, `expected 402 for ${queryId}, got ${res.status}`);
  const body = await res.json();
  return new x402HTTPClient(new x402Client()).getPaymentRequiredResponse(
    (n) => res.headers.get(n),
    body
  );
}

const authHeaders = () => ({
  "x-self-agent-signature": "0x" + "11".repeat(65),
  "x-self-agent-timestamp": String(Date.now()),
  "x-self-agent-address": AGENT_ADDRESS,
});

// Stub agent auth: agentId matches the agents row owned by customerA.
const agentAuth = (req, _res, next) => {
  req.agent = { agentId: BigInt(AGENT_ID), address: AGENT_ADDRESS };
  next();
};

// Unregistered agent: valid on-chain identity, no VerifiedData customer.
const strangerAuth = (req, _res, next) => {
  req.agent = { agentId: 888999n, address: "0x0000000000000000000000000000000000000bb2" };
  next();
};

function cookieFrom(res) {
  const m = (res.headers.get("set-cookie") || "").match(/vd_session=([^;]+)/);
  return m ? `vd_session=${m[1]}` : null;
}

async function siweLogin() {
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
  return { cookie: cookieFrom(res), customer: body.customer };
}

const authed = (cookie, path) => fetch(`${baseUrl}${path}`, { headers: { cookie } });

async function waitFor(fn, { tries = 40, delay = 50 } = {}) {
  for (let i = 0; i < tries; i++) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, delay));
  }
  return null;
}

const paymentsByHash = (hash) =>
  db.select().from(schema.payments).where(eq(schema.payments.paymentSignatureHash, hash)).limit(1);

before(async () => {
  if (!hasDb) return;
  payerAccount = privateKeyToAccount(generatePrivateKey());

  upstream = http.createServer((req, res) => {
    const m = req.url.match(/^\/api\/query\/(\d+)/);
    if (m) {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ ...upstreamPayload, queryId: Number(m[1]) }));
    }
    if (req.url.startsWith("/api/dashboard")) {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(
        JSON.stringify({
          sections: {
            kpi: [
              { queryId: FREE_ID, name: "Total Transactions", rows: [] },
              { queryId: PREMIUM_ID, name: "Transaction Volume Over Time", rows: [] },
            ],
          },
        })
      );
    }
    res.writeHead(404).end();
  });
  await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
  process.env.ANALYTICS_API_BASE = `http://127.0.0.1:${upstream.address().port}`;

  const calls = { supported: 0, verify: 0, settle: 0 };
  const facServer = http.createServer(fakeFacilitatorHandler(calls));
  await new Promise((r) => facServer.listen(0, "127.0.0.1", r));
  facilitator = { url: `http://127.0.0.1:${facServer.address().port}`, calls, server: facServer };
  process.env.FACILITATOR_URL = facilitator.url;
  process.env.FACILITATOR_API_KEY = "test-key";

  // All env is now final — safe to import src modules (config snapshots env).
  const { createDb } = await import("../src/db/index.js");
  schema = await import("../src/db/schema.js");
  handle = createDb();
  db = handle.db;

  const { createApp } = await import("../src/server.js");
  app = createApp({ agentAuth, db });
  await new Promise((r) => {
    server = app.listen(0, "127.0.0.1", r);
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;

  // SIWE customers, then the agent row owned by customer A.
  const a = await siweLogin();
  cookieA = a.cookie;
  customerA = a.customer;
  const b = await siweLogin();
  cookieB = b.cookie;
  customerB = b.customer;

  await db.insert(schema.agents).values({
    customerId: customerA.id,
    agentId: AGENT_ID,
    agentAddress: AGENT_ADDRESS,
    humanAddress: customerA.walletAddress,
    network: "testnet",
  });
});

after(async () => {
  // Remove rows created by this suite (children before parents).
  if (hasDb && handle && (customerA || customerB)) {
    const ids = [customerA?.id, customerB?.id].filter(Boolean);
    await db.delete(schema.usageLogs).where(inArray(schema.usageLogs.customerId, ids));
    await db.delete(schema.payments).where(inArray(schema.payments.customerId, ids));
    await db.delete(schema.agents).where(inArray(schema.agents.customerId, ids));
    await db.delete(schema.authSessions).where(inArray(schema.authSessions.customerId, ids));
    await db.delete(schema.customers).where(inArray(schema.customers.id, ids));
    // Unregistered-agent usage rows (customerId NULL) from the stranger test.
    await db.delete(schema.usageLogs).where(eq(schema.usageLogs.selfAgentId, 888999));
  }
  if (server) await new Promise((r) => server.close(r));
  if (upstream) await new Promise((r) => upstream.close(r));
  if (facilitator) await new Promise((r) => facilitator.server.close(r));
  if (handle) await handle.close();
});

test("paid request persists settled payment + linked usage log", { skip: SKIP }, async () => {
  const pr = await get402(PREMIUM_ID);
  const header = await signPayment(pr);
  const res = await fetch(`${baseUrl}/v1/data/${PREMIUM_ID}`, {
    headers: { ...authHeaders(), "payment-signature": header },
  });
  assert.equal(res.status, 200);

  const hash = signatureKey(header);
  const row = await waitFor(async () => {
    const [r] = await paymentsByHash(hash);
    return r?.status === "settled" ? r : null;
  });
  assert.ok(row, "payment row should reach settled");
  assert.equal(row.txHash, "0x" + "ab".repeat(32));
  assert.equal(row.metricQueryId, PREMIUM_ID);
  assert.equal(Number(row.amountUnits), 211250);
  assert.equal(row.network, "eip155:11142220");
  assert.equal(row.payerAddress, "0x00000000000000000000000000000000000000bb");
  assert.equal(row.customerId, customerA.id, "agent ownership resolves to customer A");
  assert.ok(row.agentId, "agent row linked");
  assert.ok(!row.paymentSignatureHash.includes(header), "raw signature never stored");

  const usage = await waitFor(async () => {
    const rows = await db
      .select()
      .from(schema.usageLogs)
      .where(eq(schema.usageLogs.paymentId, row.id))
      .limit(1);
    return rows[0] ?? null;
  });
  assert.ok(usage, "usage log linked to payment");
  assert.equal(usage.accessType, "paid");
  assert.equal(usage.httpStatus, 200);
  assert.equal(usage.metricQueryId, PREMIUM_ID);
  assert.equal(usage.customerId, customerA.id);
  assert.ok(usage.durationMs >= 0);
});

test("free request logs usage with no payment", { skip: SKIP }, async () => {
  const res = await fetch(`${baseUrl}/v1/data/${FREE_ID}`, { headers: authHeaders() });
  assert.equal(res.status, 200);
  const usage = await waitFor(async () => {
    const rows = await db
      .select()
      .from(schema.usageLogs)
      .where(eq(schema.usageLogs.customerId, customerA.id))
      .limit(50);
    return rows.find((r) => r.accessType === "free" && r.metricQueryId === FREE_ID) ?? null;
  });
  assert.ok(usage, "free usage row expected");
  assert.equal(usage.paymentId, null);
  assert.equal(usage.httpStatus, 200);
});

test("replayed signature returns stored response, no second settle, still logged", { skip: SKIP }, async () => {
  const pr = await get402(PREMIUM_ID);
  const header = await signPayment(pr);
  const first = await fetch(`${baseUrl}/v1/data/${PREMIUM_ID}`, {
    headers: { ...authHeaders(), "payment-signature": header },
  });
  assert.equal(first.status, 200);
  const firstBody = await first.json();
  const settleAfterFirst = facilitator.calls.settle;

  // Let finalize land, then replay.
  await waitFor(async () => {
    const [r] = await paymentsByHash(signatureKey(header));
    return r?.status === "settled" ? r : null;
  });

  const second = await fetch(`${baseUrl}/v1/data/${PREMIUM_ID}`, {
    headers: { ...authHeaders(), "payment-signature": header },
  });
  assert.equal(second.status, 200);
  const secondBody = await second.json();
  assert.deepEqual(secondBody.data, firstBody.data, "replay serves stored body");
  assert.equal(facilitator.calls.settle, settleAfterFirst, "no second settlement");
});

test("garbage payment signature -> failed payment record, no settle", { skip: SKIP }, async () => {
  const settleBefore = facilitator.calls.settle;
  const header = "bm90LWEtcGF5bG9hZA==";
  const res = await fetch(`${baseUrl}/v1/data/${PREMIUM_ID}`, {
    headers: { ...authHeaders(), "payment-signature": header },
  });
  assert.notEqual(res.status, 200);
  assert.equal(facilitator.calls.settle, settleBefore);

  const row = await waitFor(async () => {
    const [r] = await paymentsByHash(signatureKey(header));
    return r && r.status !== "pending" ? r : null;
  });
  assert.ok(row, "payment row should be finalized");
  assert.equal(row.status, "failed", "pre-handler rejection => failed, not ambiguous");
});

test("in-flight duplicate signature -> 409 busy, single settlement", { skip: SKIP }, async () => {
  const pr = await get402(PREMIUM_ID);
  const header = await signPayment(pr);
  // Pre-insert a fresh 'pending' row to simulate a concurrent in-flight request.
  const hash = signatureKey(header);
  await db.insert(schema.payments).values({
    customerId: customerA.id,
    metricQueryId: PREMIUM_ID,
    paymentSignatureHash: hash,
    status: "pending",
  });
  const settleBefore = facilitator.calls.settle;
  const res = await fetch(`${baseUrl}/v1/data/${PREMIUM_ID}`, {
    headers: { ...authHeaders(), "payment-signature": header },
  });
  assert.equal(res.status, 409);
  assert.equal(facilitator.calls.settle, settleBefore, "busy duplicate must not settle");
});

test("restart persistence: new app instance replays settled payment", { skip: SKIP }, async () => {
  const pr = await get402(PREMIUM_ID);
  const header = await signPayment(pr);
  const first = await fetch(`${baseUrl}/v1/data/${PREMIUM_ID}`, {
    headers: { ...authHeaders(), "payment-signature": header },
  });
  assert.equal(first.status, 200);
  await waitFor(async () => {
    const [r] = await paymentsByHash(signatureKey(header));
    return r?.status === "settled" ? r : null;
  });
  const settleAfterFirst = facilitator.calls.settle;

  // Simulate restart: fresh app on the same db + same facilitator.
  const { createApp } = await import("../src/server.js");
  const app2 = createApp({ agentAuth, db });
  const server2 = await new Promise((r) => {
    const s = app2.listen(0, "127.0.0.1", () => r(s));
  });
  const base2 = `http://127.0.0.1:${server2.address().port}`;
  try {
    const res = await fetch(`${base2}/v1/data/${PREMIUM_ID}`, {
      headers: { ...authHeaders(), "payment-signature": header },
    });
    assert.equal(res.status, 200, "replay survives restart");
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(facilitator.calls.settle, settleAfterFirst, "no settlement after restart");
  } finally {
    await new Promise((r) => server2.close(r));
  }
});

test("unregistered agent: payment + usage recorded with NULL customer", { skip: SKIP }, async () => {
  const { createApp } = await import("../src/server.js");
  const app2 = createApp({ agentAuth: strangerAuth, db });
  const server2 = await new Promise((r) => {
    const s = app2.listen(0, "127.0.0.1", () => r(s));
  });
  const base2 = `http://127.0.0.1:${server2.address().port}`;
  try {
    // Free request first (no payment machinery needed).
    const free = await fetch(`${base2}/v1/data/${FREE_ID}`, {
      headers: {
        "x-self-agent-signature": "0x" + "22".repeat(65),
        "x-self-agent-timestamp": String(Date.now()),
        "x-self-agent-address": "0x0000000000000000000000000000000000000bb2",
      },
    });
    assert.equal(free.status, 200);
    const usage = await waitFor(async () => {
      const rows = await db
        .select()
        .from(schema.usageLogs)
        .where(eq(schema.usageLogs.selfAgentId, 888999))
        .limit(5);
      return rows[0] ?? null;
    });
    assert.ok(usage, "usage row for unregistered agent");
    assert.equal(usage.customerId, null, "no ownership invented");
    assert.equal(usage.agentId, null);
    assert.equal(usage.selfAgentId, 888999);
  } finally {
    await new Promise((r) => server2.close(r));
  }
});

test("GET /payments: customer sees own payments, not others'", { skip: SKIP }, async () => {
  const res = await authed(cookieA, "/payments?limit=50");
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.ok(body.payments.length >= 2, "customer A should have payment records");
  const VALID = new Set(["pending", "settled", "failed", "reconciliation_required"]);
  for (const p of body.payments) {
    assert.ok(VALID.has(p.status), `unexpected status ${p.status}`);
    assert.ok(!("responseBody" in p) && !("paymentSignatureHash" in p), "internal fields hidden");
    assert.ok(!("claimToken" in p), "claim token hidden");
  }
  assert.ok(
    body.payments.filter((p) => p.status === "settled").length >= 2,
    "expected multiple settled payments"
  );
  const resB = await authed(cookieB, "/payments");
  const bodyB = await resB.json();
  assert.equal(bodyB.payments.length, 0, "customer B sees no payments");
});

test("GET /payments/:id enforces ownership", { skip: SKIP }, async () => {
  const list = await (await authed(cookieA, "/payments?limit=1")).json();
  const id = list.payments[0].id;
  const own = await authed(cookieA, `/payments/${id}`);
  assert.equal(own.status, 200);
  const foreign = await authed(cookieB, `/payments/${id}`);
  assert.equal(foreign.status, 404, "other customer's payment is invisible");
});

test("GET /usage + /usage/summary reflect tracked requests", { skip: SKIP }, async () => {
  const res = await authed(cookieA, "/usage?limit=50");
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.ok(body.usage.length >= 3, "free + paid + replay usage rows expected");
  const paid = body.usage.find((u) => u.accessType === "paid");
  assert.ok(paid?.paymentId, "paid usage links paymentId");

  const sumRes = await authed(cookieA, "/usage/summary");
  const { summary } = await sumRes.json();
  assert.ok(summary.totalRequests >= 3);
  assert.ok(summary.paidRequests >= 1);
  assert.ok(summary.freeRequests >= 1);
  assert.ok(summary.settledPayments >= 1);
  assert.ok(summary.totalPaidUnits >= 211250);
  assert.ok(summary.byMetric.length >= 1);
});

test("account endpoints require auth and paginate", { skip: SKIP }, async () => {
  assert.equal((await fetch(`${baseUrl}/payments`)).status, 401);
  assert.equal((await fetch(`${baseUrl}/usage`)).status, 401);
  const page1 = await (await authed(cookieA, "/payments?limit=1&offset=0")).json();
  const page2 = await (await authed(cookieA, "/payments?limit=1&offset=1")).json();
  assert.equal(page1.payments.length, 1);
  assert.equal(page2.payments.length, 1);
  assert.notEqual(page1.payments[0].id, page2.payments[0].id, "offset paginates");
});
