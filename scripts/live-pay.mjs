#!/usr/bin/env node
/**
 * Stage 5 live x402 payment test for a premium VerifiedData metric.
 *
 * Wallet roles (never mixed):
 *   - Self agent key (.self/agent-key.json) -> x-self-agent-* auth headers only
 *   - PAYER_PRIVATE_KEY (runtime env only)  -> EIP-3009 USDC authorization only
 *   - payTo is fixed server-side to the payment recipient wallet.
 *
 * Modes:
 *   node scripts/live-pay.mjs            dry-run (default): Self-signs the
 *                                        request, validates the 402 payment
 *                                        requirements, signs NOTHING.
 *   node scripts/live-pay.mjs --execute  live: also builds and sends a real
 *                                        PAYMENT-SIGNATURE. Requires
 *                                        PAYER_PRIVATE_KEY in the environment.
 *
 * Never prints private keys, signatures, or payment payloads.
 */
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { SelfAgent } from "@selfxyz/agent-sdk";
import { privateKeyToAccount } from "viem/accounts";
import { x402Client, x402HTTPClient } from "@x402/core/client";
import { registerExactEvmScheme } from "@x402/evm/exact/client";
import { config } from "../src/config.js";
import { getMetricById } from "../src/metrics.config.js";
import { priceAssetAmount } from "../src/pricing.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const METRIC_ID = 8625658; // Daily Gas Used, 10 credits
export const EXPECTED_PAYER = "0x9a44EC092Bc1Fb0B0AC9bF6E5687B1ef85Dd703c";

const results = [];
const check = (name, ok, detail) => {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}  ${detail}`);
};

export function parseArgs(argv) {
  return { execute: argv.includes("--execute") };
}

/** Derive the payer account; throws a safe error (never echoes the key). */
export function loadPayer(env, expected = EXPECTED_PAYER) {
  const raw = env.PAYER_PRIVATE_KEY;
  if (!raw || !/^0x[0-9a-fA-F]{64}$/.test(raw)) {
    throw new Error("PAYER_PRIVATE_KEY missing or malformed (expected 0x + 64 hex chars)");
  }
  const account = privateKeyToAccount(raw);
  if (account.address.toLowerCase() !== expected.toLowerCase()) {
    throw new Error(
      `payer key derives ${account.address}, expected ${expected} — aborting`
    );
  }
  return account;
}

/** Decode + validate the 402 payment requirements against our catalogue. */
export function checkPaymentRequirements(paymentRequired) {
  const metric = getMetricById(METRIC_ID);
  const expected = {
    ...priceAssetAmount(metric),
    network: config.x402Network,
    payTo: config.x402PayTo,
  };
  const accept = paymentRequired?.accepts?.[0];
  const problems = [];
  if (!accept) problems.push("no accepts[] entry");
  else {
    if (accept.scheme !== "exact") problems.push(`scheme=${accept.scheme}`);
    if (accept.network !== expected.network)
      problems.push(`network=${accept.network} expected ${expected.network}`);
    if (accept.amount !== expected.amount)
      problems.push(`amount=${accept.amount} expected ${expected.amount}`);
    if (accept.asset?.toLowerCase() !== expected.asset?.toLowerCase())
      problems.push(`asset=${accept.asset}`);
    if (accept.payTo?.toLowerCase() !== expected.payTo?.toLowerCase())
      problems.push(`payTo=${accept.payTo}`);
  }
  return { ok: problems.length === 0, problems, accept };
}

/** Decode a PAYMENT-RESPONSE header; returns sanitized settlement info. */
export function decodePaymentResponse(headerValue) {
  if (!headerValue) return null;
  try {
    const j = JSON.parse(Buffer.from(String(headerValue), "base64").toString("utf8"));
    return {
      success: j.success ?? null,
      transaction: j.transaction ?? null,
      network: j.network ?? null,
      payer: j.payer ?? null,
    };
  } catch {
    return { success: null, transaction: null, network: null, payer: null, malformed: true };
  }
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const { execute } = parseArgs(argv);
  const base = env.VD_BASE_URL || "http://localhost:4100";
  const metricUrl = `${base}/v1/data/${METRIC_ID}`;

  // Self agent identity — auth headers only.
  const key = JSON.parse(readFileSync(join(ROOT, ".self", "agent-key.json"), "utf8"));
  const agent = new SelfAgent({ privateKey: key.privateKey, network: "testnet" });
  console.log(`[agent] address=${agent.address} agentId=${key.agentId} mode=${execute ? "EXECUTE" : "dry-run"}`);

  // 1. Self-signed request -> expect 402 with payment requirements.
  const selfHeaders = await agent.signRequest("GET", metricUrl);
  const probe = await fetch(metricUrl, { headers: selfHeaders });
  check("Self-signed premium request -> 402", probe.status === 402, `status=${probe.status}`);
  const probeBody = await probe.json().catch(() => ({}));
  let paymentRequired = null;
  try {
    paymentRequired = new x402HTTPClient(new x402Client()).getPaymentRequiredResponse(
      (n) => probe.headers.get(n),
      probeBody
    );
  } catch {
    paymentRequired = null; // non-402 responses carry no payment requirements
  }
  const reqCheck = paymentRequired ? checkPaymentRequirements(paymentRequired) : { ok: false, problems: ["no payment requirements in response"] };
  check(
    "payment requirements match catalogue",
    reqCheck.ok,
    reqCheck.ok
      ? `amount=${reqCheck.accept.amount} asset=${reqCheck.accept.asset} payTo=${reqCheck.accept.payTo}`
      : reqCheck.problems.join("; ")
  );
  if (probe.status !== 402 || !reqCheck.ok) {
    console.log("\nAborting: server did not return the expected 402 quote.");
    return 1;
  }

  // Payer: dry-run reports configuration only; execute requires the env key.
  let payer = null;
  if (env.PAYER_PRIVATE_KEY) {
    try {
      payer = loadPayer(env);
      console.log(`[payer] address=${payer.address} (from PAYER_PRIVATE_KEY)`);
    } catch (err) {
      console.log(`[payer] ${err.message}`);
      if (execute) return 1;
    }
  } else {
    console.log("[payer] PAYER_PRIVATE_KEY not set");
    if (execute) {
      console.log("--execute requires PAYER_PRIVATE_KEY in the environment.");
      return 1;
    }
  }

  if (!execute) {
    console.log("\nDry-run complete: no payment payload created, nothing signed or broadcast.");
    console.log("Re-run with --execute and PAYER_PRIVATE_KEY set to perform the live payment.");
    return results.every((r) => r.ok) ? 0 : 1;
  }
  if (!payer) return 1;

  // 2. Build the x402 payment payload (EIP-3009 signature by the human payer).
  const client = new x402Client();
  registerExactEvmScheme(client, { signer: payer });
  const http = new x402HTTPClient(client);
  const paymentPayload = await http.createPaymentPayload(paymentRequired);
  const paymentHeaders = http.encodePaymentSignatureHeader(paymentPayload);
  const paymentSig = paymentHeaders["PAYMENT-SIGNATURE"];
  check("payment payload signed", typeof paymentSig === "string" && paymentSig.length > 0, "PAYMENT-SIGNATURE created");

  // 3. Fresh Self auth headers + payment header on the same request.
  //    (Self replay protection rejects reusing the probe signature.)
  const paidSelfHeaders = await agent.signRequest("GET", metricUrl);
  const paidHeaders = { ...paidSelfHeaders, "payment-signature": paymentSig };
  const paid = await fetch(metricUrl, { headers: paidHeaders });
  const paidBody = await paid.json().catch(() => null);
  check("paid request -> 200", paid.status === 200, `status=${paid.status}`);

  // 4. Settlement audit: PAYMENT-RESPONSE header carries the tx hash.
  const settlement = decodePaymentResponse(paid.headers.get("payment-response"));
  check(
    "PAYMENT-RESPONSE present with tx hash",
    !!settlement?.transaction,
    settlement?.transaction ? `tx=${settlement.transaction} network=${settlement.network}` : "missing/malformed"
  );
  if (settlement?.payer) {
    check(
      "settlement payer matches human wallet",
      settlement.payer.toLowerCase() === EXPECTED_PAYER.toLowerCase(),
      `payer=${settlement.payer}`
    );
  }

  // 5. Response must contain the requested metric payload, not just any JSON.
  const expectedName = getMetricById(METRIC_ID)?.name;
  const dataOk =
    paidBody?.ok === true &&
    paidBody?.metric?.queryId === METRIC_ID &&
    paidBody?.data != null &&
    paidBody?.data?.available !== false;
  check(
    "response contains requested metric data",
    dataOk,
    dataOk
      ? `metric="${paidBody.metric.name}" rows=${paidBody.data.rowCount ?? "n/a"}`
      : `unexpected body: ok=${paidBody?.ok} queryId=${paidBody?.metric?.queryId} keys=${paidBody ? Object.keys(paidBody).join(",") : "none"}`
  );
  if (dataOk) console.log(`[data] expected="${expectedName}" served="${paidBody.metric.name}"`);

  // 6. Replay: same PAYMENT-SIGNATURE must not settle twice (idempotency cache).
  const replayHeaders = await agent.signRequest("GET", metricUrl);
  const replay = await fetch(metricUrl, {
    headers: { ...replayHeaders, "payment-signature": paymentSig },
  });
  const replayBody = await replay.json().catch(() => null);
  check(
    "replayed payment signature -> cached response, no re-settle",
    replay.status === 200 && JSON.stringify(replayBody) === JSON.stringify(paidBody),
    `status=${replay.status}`
  );

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  return failed.length ? 1 : 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().then((code) => process.exit(code)).catch((err) => {
    console.error("fatal:", err?.message || err);
    process.exit(1);
  });
}
