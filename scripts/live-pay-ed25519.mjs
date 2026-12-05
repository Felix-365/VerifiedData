#!/usr/bin/env node
/**
 * Live x402 payment test for a premium VerifiedData metric using an
 * Ed25519 Self Agent (customer-controlled key).
 *
 * Wallet roles (never mixed):
 *   - Ed25519 agent key (~/.verifieddata/agent-ed25519-key.json or --key-file)
 *       -> x-self-agent-* auth headers only. Private key never leaves this
 *          machine and is never sent to VerifiedData or Self.
 *   - PAYER_PRIVATE_KEY (runtime env only) -> EIP-3009 USDC authorization only.
 *   - payTo is fixed server-side to the payment recipient wallet.
 *
 * IMPORTANT: the Ed25519 agent must already be registered on-chain
 * (ed25519-linked Self registration completed). An unregistered agent gets
 * 401 from the Self verifier BEFORE the payment gate — the 402 quote is only
 * reachable with a verified agent identity.
 *
 * Modes:
 *   node scripts/live-pay-ed25519.mjs [--key-file PATH]
 *       dry-run (default): Ed25519-signs the request, validates the 402
 *       payment requirements, signs NOTHING.
 *   node scripts/live-pay-ed25519.mjs --execute
 *       live: builds and sends a real PAYMENT-SIGNATURE. Requires
 *       PAYER_PRIVATE_KEY in the environment.
 *
 * Never prints private keys, signatures, or payment payloads.
 * Celo Sepolia only — the server hard-locks X402_NETWORK=eip155:11142220.
 */
import { join } from "node:path";
import { homedir } from "node:os";
import { x402Client, x402HTTPClient } from "@x402/core/client";
import { registerExactEvmScheme } from "@x402/evm/exact/client";
import {
  METRIC_ID,
  EXPECTED_PAYER,
  parseArgs,
  loadPayer,
  checkPaymentRequirements,
  decodePaymentResponse,
} from "./live-pay.mjs";
import { loadEd25519Agent, signEd25519Request } from "./ed25519-agent.mjs";

const results = [];
const check = (name, ok, detail) => {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}  ${detail}`);
};

function keyFileArg(argv) {
  const i = argv.indexOf("--key-file");
  return i >= 0 ? argv[i + 1] : join(homedir(), ".verifieddata", "agent-ed25519-key.json");
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const { execute } = parseArgs(argv);
  const keyFile = keyFileArg(argv);
  const base = env.VD_BASE_URL || "http://localhost:4100";
  const metricUrl = `${base}/v1/data/${METRIC_ID}`;

  // Ed25519 agent identity — auth headers only; key stays local.
  let agent;
  try {
    agent = await loadEd25519Agent(keyFile, { network: "testnet" });
  } catch (err) {
    console.log(`[agent] ${err.message}`);
    console.log("Run scripts/register-agent-ed25519.mjs first to create the key file.");
    return 1;
  }
  console.log(
    `[agent] ed25519 keytype=${agent.agentKey ? "ed25519" : "?"} address=${agent.address} mode=${execute ? "EXECUTE" : "dry-run"}`
  );

  // 1. Ed25519-signed request -> expect 402 (requires on-chain verified agent).
  const selfHeaders = await signEd25519Request(agent, "GET", metricUrl);
  const probe = await fetch(metricUrl, { headers: selfHeaders });
  check(
    "Ed25519-signed premium request -> 402",
    probe.status === 402,
    `status=${probe.status}${probe.status === 401 ? " (agent not verified on-chain — complete ed25519-linked registration first)" : ""}`
  );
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

  // 3. Fresh Ed25519 auth headers + payment header (Self replay protection
  //    rejects reusing the probe signature).
  const paidSelfHeaders = await signEd25519Request(agent, "GET", metricUrl);
  const paidHeaders = { ...paidSelfHeaders, "payment-signature": paymentSig };
  const paid = await fetch(metricUrl, { headers: paidHeaders });
  const paidBody = await paid.json().catch(() => null);
  check("paid request -> 200", paid.status === 200, `status=${paid.status}`);

  // 4. Settlement audit.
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

  // 5. Response must contain the requested metric payload.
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
      : `unexpected body: ok=${paidBody?.ok} queryId=${paidBody?.metric?.queryId}`
  );

  // 6. Replay: same PAYMENT-SIGNATURE must not settle twice.
  const replayHeaders = await signEd25519Request(agent, "GET", metricUrl);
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

const isMain = process.argv[1] && import.meta.url === new URL(`file:///${process.argv[1].replace(/\\/g, "/")}`).href;
if (isMain) {
  main().then((code) => process.exit(code)).catch((err) => {
    console.error("fatal:", err?.message || err);
    process.exit(1);
  });
}
