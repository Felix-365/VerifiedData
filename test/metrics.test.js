import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

// Env must be set before importing config/server (config reads process.env once).
process.env.PORT = "4100";
process.env.ANALYTICS_TIMEOUT_MS = "400";

let upstream; // fake analytics backend
let upstreamUrl;
let app;
let server;
let baseUrl;
let upstreamMode = "ok";

const dashboardPayload = {
  sections: {
    kpi: [
      {
        queryId: 8137345,
        key: "celo_8137345",
        title: "Total Transactions",
        section: "kpi",
        chartType: "kpi",
        executedAt: "2026-09-23T12:23:44.459496Z",
        rowCount: 1,
        columns: [{ name: "total_transactions", type: "bigint" }],
        rows: [{ total_transactions: 1464815766 }],
        source: "dune-api",
      },
    ],
  },
};

const mixedPayload = {
  sections: {
    kpi: [
      dashboardPayload.sections.kpi[0],
      // free-tier but no snapshot data -> must be stripped
      { available: false, reason: "no snapshot", queryId: 8209933, key: "celo_8209933", title: "Cumulative Unique Wallets", section: "kpi", chartType: "line" },
      // premium -> must be stripped even though it has data
      { queryId: 8625658, key: "celo_8625658", title: "Daily Gas Used", section: "gas", chartType: "table", rowCount: 1, columns: [], rows: [{}] },
    ],
  },
};

before(async () => {
  upstream = http.createServer((req, res) => {
    if (upstreamMode === "hang") return; // never respond -> timeout
    if (upstreamMode === "error500") {
      res.writeHead(500, { "content-type": "application/json" });
      return res.end(JSON.stringify({ error: "boom upstream detail" }));
    }
    if (req.url.startsWith("/api/dashboard")) {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify(upstreamMode === "mixed" ? mixedPayload : dashboardPayload));
    }
    res.writeHead(404).end();
  });
  await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
  upstreamUrl = `http://127.0.0.1:${upstream.address().port}`;

  process.env.ANALYTICS_API_BASE = upstreamUrl;

  const { createApp } = await import("../src/server.js");
  // These tests exercise the analytics proxy, not identity verification —
  // inject a middleware that marks the request as verified.
  const agentAuth = (req, _res, next) => {
    req.agent = { agentId: 1n, address: "0x0000000000000000000000000000000000000001" };
    next();
  };
  app = createApp({ agentAuth });
  await new Promise((r) => {
    server = app.listen(0, "127.0.0.1", r);
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((r) => server.close(r));
  await new Promise((r) => upstream.close(r));
});

test("GET /health returns ok", async () => {
  const res = await fetch(`${baseUrl}/health`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
});

test("GET /v1/metrics proxies dashboard data with source metadata", async () => {
  upstreamMode = "ok";
  const res = await fetch(`${baseUrl}/v1/metrics`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.source.name, "celo-analytics-dashboard");
  assert.equal(body.source.upstream, upstreamUrl);
  assert.ok(body.fetchedAt);
  // upstream payload preserved verbatim
  assert.deepEqual(body.data, dashboardPayload);
});

test("GET /v1/metrics?section=kpi passes section through", async () => {
  upstreamMode = "ok";
  const res = await fetch(`${baseUrl}/v1/metrics?section=kpi`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.data.sections.kpi[0].queryId, 8137345);
});

test("GET /v1/metrics strips unavailable and premium metrics", async () => {
  upstreamMode = "mixed";
  const res = await fetch(`${baseUrl}/v1/metrics`);
  assert.equal(res.status, 200);
  const body = await res.json();
  const ids = body.data.sections.kpi.map((i) => i.queryId);
  assert.deepEqual(ids, [8137345]); // only the available free metric survives
  upstreamMode = "ok";
});

test("upstream HTTP 500 -> 502 without leaking details", async () => {
  upstreamMode = "error500";
  const res = await fetch(`${baseUrl}/v1/metrics`);
  assert.equal(res.status, 502);
  const body = await res.json();
  assert.equal(body.ok, false);
  assert.equal(body.error, "Analytics upstream error");
  assert.ok(!JSON.stringify(body).includes("boom upstream detail"));
  upstreamMode = "ok";
});

test("upstream timeout -> 504", async () => {
  upstreamMode = "hang";
  const res = await fetch(`${baseUrl}/v1/metrics`);
  assert.equal(res.status, 504);
  const body = await res.json();
  assert.equal(body.ok, false);
  assert.equal(body.error, "Analytics upstream timed out");
  upstreamMode = "ok";
});

test("unknown route -> 404", async () => {
  const res = await fetch(`${baseUrl}/nope`);
  assert.equal(res.status, 404);
});
