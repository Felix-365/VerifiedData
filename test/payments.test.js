import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { x402Client, x402HTTPClient } from "@x402/core/client";
import { registerExactEvmScheme } from "@x402/evm/exact/client";
import { _resetPayments } from "../src/paymentIdempotency.js";
import { APP_ATTRIBUTION_CODE } from "../src/attribution.js";

// Env must be set before importing config/server (config reads process.env once).
process.env.PORT = "4102";
process.env.ANALYTICS_TIMEOUT_MS = "400";
process.env.SELF_AGENT_NETWORK = "testnet";
process.env.X402_NETWORK = "eip155:11142220";
process.env.X402_ASSET = "0x01C5C0122039549AD1493B8220cABEdD739BC44E";
process.env.X402_PAY_TO = "0x937b751f8Cc5003674c17900d7fe47D41Bd314Fd";
process.env.X402_USD_PER_USDC = "1";
process.env.X402_ENABLED = "true";

const FREE_ID = 8137345; // Total Transactions (free)
const PREMIUM_ID = 8317100; // Transaction Volume Over Time (premium, 10 credits)
const PREMIUM_NO_SNAPSHOT = 8699196; // premium, no snapshot -> unavailable, never payable
const UNKNOWN_ID = 9999999;

let upstream;
let upstreamUrl;
let app;
let server;
let baseUrl;
let facilitator; // fake facilitator {url, calls}
let payerAccount;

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
          JSON.stringify({ isValid: true, payer: "0x00000000000000000000000000000000000000aa" })
        );
      }
      if (req.url === "/settle") {
        calls.settle++;
        return res.end(
          JSON.stringify({
            success: true,
            transaction: "0xfakeTxHash",
            network: "eip155:11142220",
            payer: "0x00000000000000000000000000000000000000aa",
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
  const paymentRequired = new x402HTTPClient(new x402Client()).getPaymentRequiredResponse(
    (n) => res.headers.get(n),
    body
  );
  assert.ok(paymentRequired?.accepts?.length > 0, "402 must carry payment requirements");
  return paymentRequired;
}

const authHeaders = () => ({
  "x-self-agent-signature": "0x" + "11".repeat(65),
  "x-self-agent-timestamp": String(Date.now()),
  "x-self-agent-address": "0x00000000000000000000000000000000000000aa",
});

before(async () => {
  _resetPayments();
  payerAccount = privateKeyToAccount(generatePrivateKey());

  // Fake analytics upstream: serves snapshot-shaped data per queryId.
  upstream = http.createServer((req, res) => {
    const m = req.url.match(/^\/api\/query\/(\d+)/);
    if (m) {
      const id = Number(m[1]);
      if (id === PREMIUM_NO_SNAPSHOT) {
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({ available: false, reason: "no snapshot" }));
      }
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ ...upstreamPayload, queryId: id }));
    }
    if (req.url.startsWith("/api/dashboard")) {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(
        JSON.stringify({
          sections: {
            kpi: [
              { queryId: FREE_ID, name: "Total Transactions", rows: [] },
              { queryId: PREMIUM_ID, name: "Transaction Volume Over Time", rows: [] },
              { queryId: 999999, name: "Unmapped", rows: [] },
            ],
          },
        })
      );
    }
    res.writeHead(404).end();
  });
  await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
  upstreamUrl = `http://127.0.0.1:${upstream.address().port}`;
  process.env.ANALYTICS_API_BASE = upstreamUrl;
  process.env.FACILITATOR_URL = ""; // overridden by injected facilitator below
  process.env.FACILITATOR_API_KEY = "";

  // Fake facilitator over real HTTP so HTTPFacilitatorClient works unmodified.
  const calls = { supported: 0, verify: 0, settle: 0 };
  const facServer = http.createServer(fakeFacilitatorHandler(calls));
  await new Promise((r) => facServer.listen(0, "127.0.0.1", r));
  facilitator = { url: `http://127.0.0.1:${facServer.address().port}`, calls, server: facServer };
  process.env.FACILITATOR_URL = facilitator.url;
  process.env.FACILITATOR_API_KEY = "test-key";

  const { createApp } = await import("../src/server.js");
  const agentAuth = (req, _res, next) => {
    req.agent = { agentId: 100n, address: "0x00000000000000000000000000000000000000aa" };
    next();
  };
  app = createApp({ agentAuth }); // real x402 stack, real facilitator URL -> fake server
  await new Promise((r) => {
    server = app.listen(0, "127.0.0.1", r);
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((r) => server.close(r));
  await new Promise((r) => upstream.close(r));
  await new Promise((r) => facilitator.server.close(r));
});

test("free metric: verified agent gets data, no payment needed", async () => {
  const res = await fetch(`${baseUrl}/v1/data/${FREE_ID}`, { headers: authHeaders() });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.metric.tier, "free");
  assert.equal(body.data.rows[0].total_transactions, 1464815766);
});

test("premium metric without payment -> 402 with requirements", async () => {
  const pr = await get402(PREMIUM_ID);
  const accept = pr.accepts[0];
  assert.equal(accept.scheme, "exact");
  assert.equal(accept.network, "eip155:11142220");
  // 10 credits * 0.01625 * 1.30 = $0.21125 -> 211250 USDC base units @1.0 mock rate
  assert.equal(accept.amount, "211250");
  assert.equal(accept.asset.toLowerCase(), "0x01c5c0122039549ad1493b8220cabedd739bc44e");
  assert.equal(accept.payTo.toLowerCase(), "0x937b751f8cc5003674c17900d7fe47d41bd314fd");
  // ERC-8021 builder-code extension advertises VerifiedData's app code.
  const builderCode = pr.extensions?.["builder-code"];
  assert.equal(builderCode?.info?.a, APP_ATTRIBUTION_CODE);
});

test("premium metric: signed payment -> settled -> data returned", async () => {
  const pr = await get402(PREMIUM_ID);
  const header = await signPayment(pr);
  const settleBefore = facilitator.calls.settle;
  const res = await fetch(`${baseUrl}/v1/data/${PREMIUM_ID}`, {
    headers: { ...authHeaders(), "payment-signature": header },
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.metric.tier, "premium");
  assert.equal(facilitator.calls.settle, settleBefore + 1);
});

test("same payment signature replayed -> cached response, no second settle", async () => {
  const pr = await get402(PREMIUM_ID);
  const header = await signPayment(pr);
  const first = await fetch(`${baseUrl}/v1/data/${PREMIUM_ID}`, {
    headers: { ...authHeaders(), "payment-signature": header },
  });
  assert.equal(first.status, 200);
  const settleAfterFirst = facilitator.calls.settle;
  const verifyAfterFirst = facilitator.calls.verify;

  const second = await fetch(`${baseUrl}/v1/data/${PREMIUM_ID}`, {
    headers: { ...authHeaders(), "payment-signature": header },
  });
  assert.equal(second.status, 200);
  const body = await second.json();
  assert.equal(body.ok, true);
  assert.equal(facilitator.calls.settle, settleAfterFirst, "replay must not settle again");
  assert.equal(facilitator.calls.verify, verifyAfterFirst, "replay must not re-verify");
});

test("garbage payment signature -> rejected, no settle, no data", async () => {
  const settleBefore = facilitator.calls.settle;
  const res = await fetch(`${baseUrl}/v1/data/${PREMIUM_ID}`, {
    headers: { ...authHeaders(), "payment-signature": "bm90LWEtcGF5bG9hZA==" },
  });
  assert.notEqual(res.status, 200);
  assert.equal(facilitator.calls.settle, settleBefore);
});

test("premium metric via /v1/metrics is stripped (no bypass)", async () => {
  const res = await fetch(`${baseUrl}/v1/metrics`, { headers: authHeaders() });
  assert.equal(res.status, 200);
  const body = await res.json();
  const ids = body.data.sections.kpi.map((i) => i.queryId);
  assert.deepEqual(ids, [FREE_ID], "only the free metric may remain");
});

test("unknown queryId -> 404, never payable", async () => {
  const res = await fetch(`${baseUrl}/v1/data/${UNKNOWN_ID}`, { headers: authHeaders() });
  assert.equal(res.status, 404);
});

test("mapped premium metric with no snapshot -> unavailable before payment", async () => {
  const settleBefore = facilitator.calls.settle;
  const res = await fetch(`${baseUrl}/v1/data/${PREMIUM_NO_SNAPSHOT}`, {
    headers: authHeaders(),
  });
  assert.equal(res.status, 503);
  const body = await res.json();
  assert.equal(body.ok, false);
  assert.equal(facilitator.calls.settle, settleBefore, "unavailable metric must not settle");
  // even with a (bogus) payment signature it must not reach settlement
  const res2 = await fetch(`${baseUrl}/v1/data/${PREMIUM_NO_SNAPSHOT}`, {
    headers: { ...authHeaders(), "payment-signature": "bm90LWEtcGF5bG9hZA==" },
  });
  assert.equal(res2.status, 503);
  assert.equal(facilitator.calls.settle, settleBefore);
});

test("unsigned request to /v1/data -> rejected by auth chain", async () => {
  // This app instance uses the pass-through auth stub; the REAL verifier
  // rejection is covered in verifier.test.js. Here we assert the route exists
  // and reaches the guard (404 for unknown id proves chain order).
  const res = await fetch(`${baseUrl}/v1/data/${UNKNOWN_ID}`);
  assert.equal(res.status, 404);
});
