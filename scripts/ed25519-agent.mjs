#!/usr/bin/env node
/**
 * Customer-side Ed25519 agent loader + request signer for VerifiedData.
 *
 * Loads the private key from the customer-controlled key file written by
 * scripts/register-agent-ed25519.mjs (~/.verifieddata/agent-ed25519-key.json
 * by default). The key NEVER leaves this machine: it is used only to produce
 * Self Agent ID request signatures locally.
 *
 * Produces the exact headers the installed @selfxyz/agent-sdk verifier
 * expects for Ed25519 agents:
 *   x-self-agent-keytype: ed25519
 *   x-self-agent-key:     0x + 64-hex public key
 *   x-self-agent-signature: 0x + 128-hex Ed25519 signature over the raw bytes
 *                          of keccak256(timestamp + METHOD + canonicalUrl +
 *                          keccak256(body))
 *   x-self-agent-timestamp: unix ms
 *
 * Never prints private keys, signatures, or tokens.
 */
import { readFileSync } from "node:fs";
import { Ed25519Agent } from "@selfxyz/agent-sdk";

export const DEFAULT_KEY_FILE = null; // resolved by callers (needs os.homedir)

/**
 * Load an Ed25519 agent from a key file produced by the registration CLI.
 * @param {string} keyFile path to the JSON key file
 * @param {object} [opts] { network: "testnet"|"mainnet" }
 * @returns {Promise<Ed25519Agent>}
 * @throws on missing file, malformed JSON, wrong algorithm, or bad key material.
 */
export async function loadEd25519Agent(keyFile, { network = "testnet" } = {}) {
  if (!keyFile) throw new Error("key file path is required");
  let saved;
  try {
    saved = JSON.parse(readFileSync(keyFile, "utf8"));
  } catch (err) {
    if (err?.code === "ENOENT") throw new Error(`key file not found: ${keyFile}`);
    throw new Error(`key file is not valid JSON: ${keyFile}`);
  }
  if (saved.algorithm !== "ed25519" || typeof saved.privateKey !== "string") {
    throw new Error("key file is not an Ed25519 VerifiedData key file");
  }
  if (!/^[0-9a-fA-F]{64}$/.test(saved.privateKey)) {
    throw new Error("key file privateKey is malformed (expected 64 hex chars)");
  }
  const agent = new Ed25519Agent({ privateKey: saved.privateKey, network });
  // Cross-check: derived address must match the stored public key identity.
  const expectedPub = String(saved.publicKey || "").toLowerCase();
  if (expectedPub && agent.agentKey.toLowerCase() !== `0x${expectedPub}`) {
    throw new Error("key file publicKey does not match privateKey — file may be corrupt");
  }
  return agent;
}

/**
 * Sign a request with the Ed25519 agent. Returns the x-self-agent-* headers.
 * The private key is used inside the SDK and never returned or logged.
 */
export async function signEd25519Request(agent, method, url, body) {
  return agent.signRequest(method, url, body);
}
