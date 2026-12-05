#!/usr/bin/env node
/**
 * Live end-to-end verification of Self Agent ID gating on /v1/metrics.
 *
 * - Loads the agent key from .self/agent-key.json (never printed).
 * - Signs real requests with SelfAgent (SDK 0.3.1, network=testnet).
 * - Positive: signed GET /v1/metrics -> expect 200 + analytics data.
 * - Negative: unsigned, tampered signature, and replayed request -> expect 401.
 * - Upstream-isolation: spins up a stub upstream + a second VerifiedData
 *   instance and asserts rejected requests never reach it.
 *
 * No registrations, no transactions, no key material printed.
 */
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import http from "node:http";
import { SelfAgent, getAgentInfo } from "@selfxyz/agent-sdk";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const BASE = process.env.VD_BASE_URL || "http://localhost:4100";
const key = JSON.parse(readFileSync(join(ROOT, ".self", "agent-key.json"), "utf8"));

const agent = new SelfAgent({ privateKey: key.privateKey, network: "testnet" });
console.log(`[agent] address=${agent.address} agentId=${key.agentId}`);

const info = await getAgentInfo(key.agentId, { network: "testnet" });
console.log(`[agent] on-chain: isVerified=${info.isVerified} hasHumanProof=${info.hasHumanProof} isProofFresh=${info.isProofFresh}`);
if (!info.isVerified) throw new Error("agent is not verified on-chain; aborting");

const results = [];
const check = (name, ok, detail) => {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}  ${detail}`);
};

// --- 1. Signed request -> expect 200 + analytics ---
const url = `${BASE}/v1/metrics`;
const headers = await agent.signRequest("GET", url);
const res1 = await fetch(url, { headers });
const body1 = await res1.json().catch(() => null);
check(
  "signed GET /v1/metrics",
  res1.status === 200 && body1?.ok === true && body1?.source?.name === "celo-analytics-dashboard",
  `status=${res1.status} source=${body1?.source?.name} sections=${body1?.data ? Object.keys(body1.data.sections || {}).join(",") : "none"}`
);

// --- 2. Unsigned -> expect 401 ---
const res2 = await fetch(url);
check("unsigned GET /v1/metrics", res2.status === 401, `status=${res2.status}`);

// --- 3. Tampered signature -> expect 401 ---
const tampered = { ...headers };
const sig = tampered["x-self-agent-signature"];
// Flip a hex digit inside `r` (not the trailing v byte — ethers normalizes
// v 0/1 -> 27/28, which can produce an equivalent signature).
const mid = 10 + (sig.length % 7);
tampered["x-self-agent-signature"] =
  sig.slice(0, mid) + (sig[mid] === "0" ? "1" : "0") + sig.slice(mid + 1);
const res3 = await fetch(url, { headers: tampered });
check("tampered signature", res3.status === 401, `status=${res3.status}`);

// --- 4. Replay: identical signed request again -> expect 401 ---
const res4 = await fetch(url, { headers });
check("replayed signed request", res4.status === 401, `status=${res4.status}`);

// --- 5. Signed request with ?section= passthrough ---
const headersQ = await agent.signRequest("GET", `${BASE}/v1/metrics?section=kpi`);
const res5 = await fetch(`${BASE}/v1/metrics?section=kpi`, { headers: headersQ });
const body5 = await res5.json().catch(() => null);
check(
  "signed GET /v1/metrics?section=kpi",
  res5.status === 200 && body5?.ok === true,
  `status=${res5.status}`
);

// --- 6. Upstream isolation: rejected requests must not hit analytics upstream ---
{
  let upstreamHits = 0;
  const stub = http.createServer((_req, res) => {
    upstreamHits += 1;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, stub: true }));
  });
  await new Promise((r) => stub.listen(0, "127.0.0.1", r));
  const stubUrl = `http://127.0.0.1:${stub.address().port}`;

  const child = spawn(process.execPath, [join(ROOT, "src", "server.js")], {
    env: { ...process.env, PORT: "4199", ANALYTICS_API_BASE: stubUrl, SELF_AGENT_NETWORK: "testnet" },
    stdio: "ignore",
  });
  try {
    // wait for readiness
    for (let i = 0; i < 50; i++) {
      try {
        const r = await fetch("http://127.0.0.1:4199/health");
        if (r.ok) break;
      } catch {}
      await new Promise((r) => setTimeout(r, 200));
    }
    const iso = "http://127.0.0.1:4199";
    const before = upstreamHits;
    await fetch(`${iso}/v1/metrics`); // unsigned
    await fetch(`${iso}/v1/metrics`, { headers: tampered }); // tampered
    await fetch(`${iso}/health`); // public, no upstream anyway
    check(
      "rejected requests never call upstream",
      upstreamHits === before,
      `upstreamHits delta=${upstreamHits - before}`
    );
    // sanity: a VALID signed request DOES reach the stub upstream
    const h = await agent.signRequest("GET", `${iso}/v1/metrics`);
    const okRes = await fetch(`${iso}/v1/metrics`, { headers: h });
    check(
      "verified request reaches upstream",
      okRes.status === 200 && upstreamHits === before + 1,
      `status=${okRes.status} upstreamHits=${upstreamHits}`
    );
  } finally {
    child.kill();
    await new Promise((r) => stub.close(r));
  }
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
