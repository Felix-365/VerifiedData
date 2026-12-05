#!/usr/bin/env node
/**
 * Diagnostic: reproduce the browser x402 payment payload in Node (viem signer,
 * same @x402/* versions) against the LIVE backend + facilitator.
 * Uses a THROWAWAY payer key — no real funds, no user wallet involved.
 * Verifies whether invalid_exact_evm_payload_signature is a payload bug or a
 * MetaMask-specific signing issue. Prints no secrets.
 */
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { SelfAgent } from "@selfxyz/agent-sdk";
import { x402Client, x402HTTPClient } from "@x402/core/client";
import { registerExactEvmScheme } from "@x402/evm/exact/client";
import { decodePaymentRequiredHeader } from "@x402/core/http";
import { privateKeyToAccount } from "viem/accounts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const BASE = "http://localhost:4100";
const PATH = "/v1/data/8271515";

const agentKey = JSON.parse(readFileSync(join(ROOT, ".self", "agent-key.json"), "utf8"));
const agent = new SelfAgent({ privateKey: agentKey.privateKey, network: "testnet" });

// Throwaway payer — signature will verify structurally; settlement will fail
// for insufficient funds, which is FINE: we only care about the verify stage.
const payer = privateKeyToAccount(
  "0x" + "11".repeat(32) // deterministic test key, not a real wallet
);
console.log("[payer] throwaway address:", payer.address);

// 1. Self-signed request -> 402 + payment requirements
const signedUrl = BASE + PATH;
const agentHeaders = await agent.signRequest("GET", signedUrl);
const res402 = await fetch(signedUrl, { headers: agentHeaders });
const prHeader = res402.headers.get("payment-required");
console.log("[402] status:", res402.status);
if (!prHeader) throw new Error("no payment-required header");
const required = decodePaymentRequiredHeader(prHeader);
console.log("[req] accepts[0]:", JSON.stringify(required.accepts?.[0] ?? required));

// 2. Build PAYMENT-SIGNATURE exactly like the browser does
const signer = {
  address: payer.address,
  signTypedData: (args) => payer.signTypedData(args),
};
const client = new x402Client();
registerExactEvmScheme(client, { signer });
const http = new x402HTTPClient(client);
const paymentRequired = {
  x402Version: required.x402Version ?? 2,
  accepts: required.accepts,
};
const payload = await http.createPaymentPayload(paymentRequired);
console.log("[payload] x402Version:", payload.x402Version);
console.log("[payload] authorization:", JSON.stringify(payload.payload?.authorization ?? payload.payload));
const encoded = http.encodePaymentSignatureHeader(payload);
const sigHeader = encoded["PAYMENT-SIGNATURE"];
console.log("[payload] PAYMENT-SIGNATURE length:", sigHeader?.length);

// 3. Submit to backend with Self agent auth
const headers = await agent.signRequest("GET", signedUrl);
headers["payment-signature"] = sigHeader;
const res = await fetch(signedUrl, { headers });
const presp = res.headers.get("payment-response");
console.log("[result] status:", res.status);
if (presp) console.log("[result] payment-response:", presp.slice(0, 600));
const body = await res.json().catch(() => null);
console.log("[result] body:", JSON.stringify(body)?.slice(0, 400));
