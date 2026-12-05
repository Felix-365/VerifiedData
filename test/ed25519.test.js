import { test } from "node:test";
import assert from "node:assert/strict";
import { Ed25519Agent } from "@selfxyz/agent-sdk";
import {
  generateKeyPair,
  publicKeyHex,
  secretKeyHex,
  signChallengeHash,
  verifyChallengeSignature,
  deriveAgentAddress,
  PUBKEY_RE,
  SIGNATURE_RE,
} from "../src/ed25519.js";

// Unit tests for src/ed25519.js — the wire-format helpers still used by the
// customer-side CLI scripts (scripts/register-agent-ed25519.mjs,
// scripts/ed25519-agent.mjs) and by legacy ed25519 agent records.
// VerifiedData's own registration API is EVM-only; there are no ed25519
// HTTP endpoints left to test here.

test("ed25519 keypair generation produces 32-byte keys and 64-hex pubkey", async () => {
  const { secretKey, publicKey } = await generateKeyPair();
  assert.equal(secretKey.length, 32);
  assert.equal(publicKey.length, 32);
  const pk = publicKeyHex(publicKey);
  assert.match(pk, /^[0-9a-f]{64}$/);
  assert.ok(PUBKEY_RE.test(pk));
});

test("signChallengeHash signs the 32 RAW bytes, not the hex string", async () => {
  const { secretKey, publicKey } = await generateKeyPair();
  const challengeHash = "0x" + "ab".repeat(32);
  const sig = await signChallengeHash(secretKey, challengeHash);
  assert.match(sig, SIGNATURE_RE);
  assert.equal(sig.length, 128);
  // signature verifies over raw bytes
  assert.equal(await verifyChallengeSignature(publicKey, challengeHash, sig), true);
});

test("deriveAgentAddress matches the SDK's Ed25519Agent.address", async () => {
  const { secretKey, publicKey } = await generateKeyPair();
  const ours = deriveAgentAddress(publicKey);
  const agent = new Ed25519Agent({ privateKey: secretKeyHex(secretKey), network: "testnet" });
  assert.equal(ours.toLowerCase(), agent.address.toLowerCase());
});
