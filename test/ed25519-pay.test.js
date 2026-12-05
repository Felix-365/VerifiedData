import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as ed from "@noble/ed25519";
import { hexToBytes } from "@noble/hashes/utils";
import { computeSigningMessage } from "@selfxyz/agent-sdk";
import {
  generateKeyPair,
  publicKeyHex,
  secretKeyHex,
  deriveAgentAddress,
} from "../src/ed25519.js";

// Env must be set before importing modules that read config (live-pay.mjs -> config).
process.env.X402_NETWORK = "eip155:11142220";
process.env.X402_ASSET = "0x01C5C0122039549AD1493B8220cABEdD739BC44E";
process.env.X402_PAY_TO = "0x937b751f8Cc5003674c17900d7fe47D41Bd314Fd";
process.env.X402_USD_PER_USDC = "1";
process.env.X402_ENABLED = "true";
process.env.SELF_AGENT_NETWORK = "testnet";
process.env.ANALYTICS_API_BASE = "http://localhost:4000";

const { config } = await import("../src/config.js");
const { loadEd25519Agent, signEd25519Request } = await import("../scripts/ed25519-agent.mjs");
const {
  METRIC_ID,
  EXPECTED_PAYER,
  checkPaymentRequirements,
  decodePaymentResponse,
} = await import("../scripts/live-pay.mjs");
const { getMetricById } = await import("../src/metrics.config.js");
const { priceAssetAmount } = await import("../src/pricing.js");
const { main: livePayEd25519 } = await import("../scripts/live-pay-ed25519.mjs");

// ── fixtures ────────────────────────────────────────────────────────────────
let tmpDir;
let keyFile;
let secretKeyHexStr;
let publicKeyHexStr;
let agent;

before(async () => {
  tmpDir = mkdtempSync(join(tmpdir(), "vd-ed25519-"));
  const kp = await generateKeyPair();
  secretKeyHexStr = secretKeyHex(kp.secretKey);
  publicKeyHexStr = publicKeyHex(kp.publicKey);
  keyFile = join(tmpDir, "agent-ed25519-key.json");
  writeFileSync(
    keyFile,
    JSON.stringify({
      version: 1,
      algorithm: "ed25519",
      publicKey: publicKeyHexStr,
      privateKey: secretKeyHexStr,
      createdAt: new Date().toISOString(),
    })
  );
  agent = await loadEd25519Agent(keyFile, { network: "testnet" });
});

after(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

// ── key loading ─────────────────────────────────────────────────────────────

test("loadEd25519Agent loads key, derives matching address, does not modify file", async () => {
  const beforeContent = readFileSync(keyFile, "utf8");
  const a = await loadEd25519Agent(keyFile, { network: "testnet" });
  assert.equal(a.agentKey.toLowerCase(), `0x${publicKeyHexStr}`);
  assert.equal(a.address.toLowerCase(), deriveAgentAddress(publicKeyHexStr));
  assert.equal(readFileSync(keyFile, "utf8"), beforeContent, "key file must not be modified");
});

test("loadEd25519Agent rejects missing/malformed/wrong files", async () => {
  await assert.rejects(() => loadEd25519Agent(join(tmpDir, "nope.json")), /not found/);
  const bad1 = join(tmpDir, "bad.json");
  writeFileSync(bad1, "not json{");
  await assert.rejects(() => loadEd25519Agent(bad1), /not valid JSON/);
  const bad2 = join(tmpDir, "evm.json");
  writeFileSync(bad2, JSON.stringify({ algorithm: "secp256k1", privateKey: "ab".repeat(32) }));
  await assert.rejects(() => loadEd25519Agent(bad2), /not an Ed25519/);
  const bad3 = join(tmpDir, "badhash.json");
  writeFileSync(bad3, JSON.stringify({ algorithm: "ed25519", privateKey: "zz".repeat(32), publicKey: publicKeyHexStr }));
  await assert.rejects(() => loadEd25519Agent(bad3), /malformed/);
  const bad4 = join(tmpDir, "mismatch.json");
  writeFileSync(
    bad4,
    JSON.stringify({ algorithm: "ed25519", privateKey: secretKeyHexStr, publicKey: "00".repeat(32) })
  );
  await assert.rejects(() => loadEd25519Agent(bad4), /does not match/);
});

// ── request signing ─────────────────────────────────────────────────────────

test("signEd25519Request produces the exact verifier header set", async () => {
  const url = "http://localhost:4100/v1/data/8625658";
  const headers = await signEd25519Request(agent, "GET", url);
  assert.equal(headers["x-self-agent-keytype"], "ed25519");
  assert.equal(headers["x-self-agent-key"], `0x${publicKeyHexStr}`);
  assert.match(headers["x-self-agent-signature"], /^0x[0-9a-f]{128}$/);
  const ts = Number(headers["x-self-agent-timestamp"]);
  assert.ok(Number.isFinite(ts) && Math.abs(Date.now() - ts) < 60_000, "fresh timestamp");
});

test("signature verifies against the SDK's computeSigningMessage bytes", async () => {
  const url = "http://localhost:4100/v1/data/8625658";
  const headers = await signEd25519Request(agent, "GET", url);
  // Exactly what SelfAgentVerifier.verify() does for keytype=ed25519:
  const message = computeSigningMessage(
    headers["x-self-agent-timestamp"],
    "GET",
    url,
    undefined
  );
  const msgBytes = hexToBytes(message.slice(2)); // 32 raw bytes of the keccak digest
  const sigBytes = hexToBytes(headers["x-self-agent-signature"].slice(2));
  const pubBytes = hexToBytes(publicKeyHexStr);
  assert.equal(await ed.verifyAsync(sigBytes, msgBytes, pubBytes), true);
});

test("signature fails verification for a different URL/method/body", async () => {
  const headers = await signEd25519Request(agent, "GET", "http://localhost:4100/v1/data/8625658");
  const sigBytes = hexToBytes(headers["x-self-agent-signature"].slice(2));
  const pubBytes = hexToBytes(publicKeyHexStr);
  const ts = headers["x-self-agent-timestamp"];
  for (const [m, u, b] of [
    ["GET", "http://localhost:4100/v1/data/9999999", undefined],
    ["POST", "http://localhost:4100/v1/data/8625658", undefined],
    ["GET", "http://localhost:4100/v1/data/8625658", "{}"],
  ]) {
    const msgBytes = hexToBytes(computeSigningMessage(ts, m, u, b).slice(2));
    assert.equal(await ed.verifyAsync(sigBytes, msgBytes, pubBytes), false);
  }
});

test("private key never appears in headers or agent serialization", async () => {
  const headers = await signEd25519Request(agent, "GET", "http://localhost:4100/v1/data/1");
  const blob = JSON.stringify({ headers, agent: String(agent) });
  assert.ok(!blob.includes(secretKeyHexStr), "private key must not leak");
  assert.ok(!blob.includes(secretKeyHexStr.slice(0, 32)), "partial key must not leak");
});

// ── payment requirements (shared helpers, agent-agnostic) ──────────────────

function fakePaymentRequired(overrides = {}) {
  const metric = getMetricById(METRIC_ID);
  const base = priceAssetAmount(metric);
  return {
    accepts: [
      {
        scheme: "exact",
        network: config.x402Network,
        amount: base.amount,
        asset: base.asset,
        payTo: config.x402PayTo,
        ...overrides,
      },
    ],
  };
}

test("checkPaymentRequirements accepts a correct 402 quote", () => {
  const r = checkPaymentRequirements(fakePaymentRequired());
  assert.equal(r.ok, true, r.problems?.join("; "));
});

test("checkPaymentRequirements rejects wrong network/amount/payTo/asset", () => {
  for (const bad of [
    { network: "eip155:1" },
    { amount: "1" },
    { payTo: "0x0000000000000000000000000000000000000001" },
    { asset: "0x0000000000000000000000000000000000000002" },
    { scheme: "upto" },
  ]) {
    const r = checkPaymentRequirements(fakePaymentRequired(bad));
    assert.equal(r.ok, false, `should reject ${JSON.stringify(bad)}`);
  }
});

test("decodePaymentResponse parses settlement, handles garbage", () => {
  const payload = Buffer.from(
    JSON.stringify({ success: true, transaction: "0xabc", network: "eip155:11142220", payer: EXPECTED_PAYER })
  ).toString("base64");
  const d = decodePaymentResponse(payload);
  assert.equal(d.success, true);
  assert.equal(d.transaction, "0xabc");
  assert.equal(decodePaymentResponse("!!!notbase64!!!")?.malformed, true);
  assert.equal(decodePaymentResponse(null), null);
});

// ── dry-run end-to-end against a stub 402 server (offline, no chain) ────────

test("live-pay-ed25519 dry-run: Ed25519 headers -> stub 402 -> requirements validated", async () => {
  const metric = getMetricById(METRIC_ID);
  const base = priceAssetAmount(metric);
  const paymentRequired = {
    x402Version: 2,
    accepts: [
      {
        scheme: "exact",
        network: config.x402Network,
        amount: base.amount,
        asset: base.asset,
        payTo: config.x402PayTo,
        maxTimeoutSeconds: 300,
        extra: { name: "USDC", version: "2" },
      },
    ],
  };
  const prHeader = Buffer.from(JSON.stringify(paymentRequired)).toString("base64");

  const seen = { selfHeaders: null };
  const stub = http.createServer((req, res) => {
    seen.selfHeaders = req.headers;
    res.writeHead(402, {
      "content-type": "application/json",
      "payment-required": prHeader,
    });
    res.end(JSON.stringify({ error: "payment required" }));
  });
  await new Promise((r) => stub.listen(0, "127.0.0.1", r));
  try {
    const base2 = `http://127.0.0.1:${stub.address().port}`;
    const code = await livePayEd25519(
      ["--key-file", keyFile],
      { VD_BASE_URL: base2, PAYER_PRIVATE_KEY: "" }
    );
    assert.equal(code, 0, "dry-run should pass all checks");
    // The stub saw proper Ed25519 Self headers.
    assert.equal(seen.selfHeaders["x-self-agent-keytype"], "ed25519");
    assert.equal(seen.selfHeaders["x-self-agent-key"], `0x${publicKeyHexStr}`);
    assert.match(seen.selfHeaders["x-self-agent-signature"], /^0x[0-9a-f]{128}$/);
  } finally {
    await new Promise((r) => stub.close(r));
  }
});

test("live-pay-ed25519 aborts safely on non-402 response", async () => {
  const stub = http.createServer((_req, res) => {
    res.writeHead(401, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: false, error: "authentication required" }));
  });
  await new Promise((r) => stub.listen(0, "127.0.0.1", r));
  try {
    const code = await livePayEd25519(
      ["--key-file", keyFile],
      { VD_BASE_URL: `http://127.0.0.1:${stub.address().port}`, PAYER_PRIVATE_KEY: "" }
    );
    assert.equal(code, 1, "should abort when no 402 quote is returned");
  } finally {
    await new Promise((r) => stub.close(r));
  }
});
