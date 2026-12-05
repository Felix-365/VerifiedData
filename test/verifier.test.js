import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

// Env must be set before importing config/server (config reads process.env once).
process.env.PORT = "4101";
process.env.ANALYTICS_TIMEOUT_MS = "400";
process.env.SELF_AGENT_NETWORK = "testnet";

let upstream;
let upstreamUrl;
let app;
let server;
let baseUrl;
let upstreamHits = 0;

before(async () => {
  upstream = http.createServer((req, res) => {
    upstreamHits += 1;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, data: { ping: true } }));
  });
  await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
  upstreamUrl = `http://127.0.0.1:${upstream.address().port}`;
  process.env.ANALYTICS_API_BASE = upstreamUrl;

  const { createApp } = await import("../src/server.js");

  // App A: REAL SDK verifier (testnet config, no RPC needed for header/signature
  // failures — they are rejected before any on-chain lookup).
  app = createApp();
  await new Promise((r) => {
    server = app.listen(0, "127.0.0.1", r);
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((r) => server.close(r));
  await new Promise((r) => upstream.close(r));
});

test("unsigned request -> 401, upstream never called", async () => {
  const before = upstreamHits;
  const res = await fetch(`${baseUrl}/v1/metrics`);
  assert.equal(res.status, 401);
  const body = await res.json();
  assert.ok(typeof body.error === "string" && body.error.length > 0);
  assert.equal(upstreamHits, before);
});

test("invalid signature -> 401, upstream never called", async () => {
  const before = upstreamHits;
  const res = await fetch(`${baseUrl}/v1/metrics`, {
    headers: {
      "x-self-agent-signature": "0x" + "00".repeat(65),
      "x-self-agent-timestamp": String(Date.now()),
      "x-self-agent-address": "0x0000000000000000000000000000000000000001",
    },
  });
  assert.equal(res.status, 401);
  const body = await res.json();
  assert.ok(typeof body.error === "string" && body.error.length > 0);
  assert.equal(upstreamHits, before);
});

test("stale timestamp -> 401, upstream never called", async () => {
  const before = upstreamHits;
  const res = await fetch(`${baseUrl}/v1/metrics`, {
    headers: {
      "x-self-agent-signature": "0x" + "00".repeat(65),
      "x-self-agent-timestamp": String(Date.now() - 10 * 60 * 1000),
      "x-self-agent-address": "0x0000000000000000000000000000000000000001",
    },
  });
  assert.equal(res.status, 401);
  assert.equal(upstreamHits, before);
});

test("mocked verified agent -> 200 and analytics data proxied", async () => {
  const { createApp } = await import("../src/server.js");
  const agentAuth = (req, _res, next) => {
    req.agent = { agentId: 7n, address: "0x00000000000000000000000000000000000000aa" };
    next();
  };
  const verifiedApp = createApp({ agentAuth });
  const verifiedServer = await new Promise((r) => {
    const s = verifiedApp.listen(0, "127.0.0.1", () => r(s));
  });
  try {
    const port = verifiedServer.address().port;
    const res = await fetch(`http://127.0.0.1:${port}/v1/metrics?section=kpi`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.deepEqual(body.data, { ok: true, data: { ping: true } });
  } finally {
    await new Promise((r) => verifiedServer.close(r));
  }
});
