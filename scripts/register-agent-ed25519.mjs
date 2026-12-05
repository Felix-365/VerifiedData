#!/usr/bin/env node
/**
 * VerifiedData — customer-side Ed25519 Self Agent registration.
 *
 * RUNS ON THE CUSTOMER'S OWN COMPUTER. The Ed25519 private key is generated
 * locally, stored only in a local file, and is NEVER sent to VerifiedData or
 * to Self's API — only the public key and a signature over Self's public
 * challenge leave this machine.
 *
 * Prerequisites:
 *   - `npm install` has been run in this repository.
 *   - The customer has a VerifiedData account (SIWE login) and copies the
 *     `vd_session` cookie value from their browser into VD_SESSION_COOKIE.
 *
 * Usage:
 *   set VD_SESSION_COOKIE=vd_session=<token>     (Windows cmd)
 *   export VD_SESSION_COOKIE=vd_session=<token>   (bash)
 *   node scripts/register-agent-ed25519.mjs [--key-file PATH] [--api-base URL]
 *                                            [--force] [--timeout-min N]
 *
 * Options:
 *   --key-file PATH   where to store the key (default: ~/.verifieddata/agent-ed25519-key.json)
 *   --api-base URL    VerifiedData API base (default: http://localhost:4100)
 *   --force           overwrite an existing key file (DESTRUCTIVE — old key lost)
 *   --timeout-min N   max minutes to wait for human verification (default 30)
 *
 * The private key is never printed. If the key file is lost, the agent
 * identity is unrecoverable — back it up somewhere safe.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import {
  generateKeyPair,
  publicKeyHex,
  secretKeyHex,
  secretKeyFromHex,
  signChallengeHash,
  deriveAgentAddress,
} from "../src/ed25519.js";

// ── args ────────────────────────────────────────────────────────────────────
const args = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : dflt;
};
const has = (name) => args.includes(`--${name}`);

const API_BASE = (opt("api-base", process.env.VD_API_BASE || "http://localhost:4100")).replace(/\/+$/, "");
const KEY_FILE = opt("key-file", join(homedir(), ".verifieddata", "agent-ed25519-key.json"));
const TIMEOUT_MS = Number(opt("timeout-min", "30")) * 60 * 1000;
const POLL_MS = 5000;

const rawCookie = process.env.VD_SESSION_COOKIE || "";
const COOKIE = rawCookie.startsWith("vd_session=") ? rawCookie : rawCookie ? `vd_session=${rawCookie}` : "";
if (!COOKIE) {
  console.error("VD_SESSION_COOKIE is required (the vd_session cookie from your VerifiedData login).");
  process.exit(1);
}

const api = async (path, init = {}) => {
  const res = await fetch(`${API_BASE}${path}`, {
    ...init,
    headers: { cookie: COOKIE, "content-type": "application/json", ...(init.headers || {}) },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(body.error || `HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return body;
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── key management ──────────────────────────────────────────────────────────
function loadOrCreateKey() {
  if (!existsSync(KEY_FILE)) return null;
  if (has("force")) {
    console.log("--force: generating a NEW key; the previous file will be overwritten.");
    return null;
  }
  const saved = JSON.parse(readFileSync(KEY_FILE, "utf8"));
  if (saved.algorithm === "ed25519" && saved.privateKey && saved.publicKey) {
    console.log(`Loaded existing Ed25519 key from ${KEY_FILE}`);
    return { secretKey: secretKeyFromHex(saved.privateKey), publicKey: saved.publicKey };
  }
  console.error("Existing key file is not a valid Ed25519 key file. Use --force to replace it.");
  process.exit(1);
}

async function main() {
  let key = loadOrCreateKey();
  let publicKeyHexStr;
  let secretKey;

  if (key) {
    publicKeyHexStr = key.publicKey;
    secretKey = key.secretKey;
  } else {
    const kp = await generateKeyPair();
    secretKey = kp.secretKey;
    publicKeyHexStr = publicKeyHex(kp.publicKey);
    mkdirSync(dirname(KEY_FILE), { recursive: true });
    const payload = {
      version: 1,
      algorithm: "ed25519",
      publicKey: publicKeyHexStr,
      privateKey: secretKeyHex(secretKey),
      createdAt: new Date().toISOString(),
      warning:
        "This file contains your agent private key. Anyone with it can act as your agent. Back it up securely and never commit it to git.",
    };
    writeFileSync(KEY_FILE, JSON.stringify(payload, null, 2), { mode: 0o600 });
    try {
      chmodSync(KEY_FILE, 0o600);
    } catch {
      /* Windows ACLs differ; mode is best-effort */
    }
    console.log(`Generated Ed25519 keypair. Private key saved to ${KEY_FILE} (mode 0600).`);
    console.log("BACK UP THIS FILE somewhere safe — if it is lost, the agent identity is unrecoverable.\n");
  }

  const derivedAddress = deriveAgentAddress(publicKeyHexStr);
  console.log(`Agent public key: ${publicKeyHexStr}`);
  console.log(`Derived agent address: ${derivedAddress}\n`);

  // Step 1: challenge (server adds the customer's human wallet itself)
  console.log("Requesting Ed25519 registration challenge...");
  const { challengeHash } = await api("/agents/registration/ed25519-challenge", {
    method: "POST",
    body: JSON.stringify({ pubkey: publicKeyHexStr }),
  });

  // Step 2: sign the 32 RAW bytes of challengeHash locally
  const signature = await signChallengeHash(secretKey, challengeHash);

  // Step 3: start ed25519-linked registration
  console.log("Starting ed25519-linked registration...");
  const { registration } = await api("/agents/registration/start", {
    method: "POST",
    body: JSON.stringify({
      mode: "ed25519-linked",
      ed25519Pubkey: publicKeyHexStr,
      ed25519Signature: signature,
    }),
  });

  console.log("\n=== ACTION REQUIRED: complete human verification in the Self app ===\n");
  if (registration.deepLink) console.log(`Deep link: ${registration.deepLink}`);
  if (registration.scanUrl) console.log(`QR image:   ${registration.scanUrl}`);
  for (const line of registration.humanInstructions ?? []) console.log(`  - ${line}`);
  console.log(`\nSession expires: ${registration.expiresAt}`);
  console.log("Polling for completion...\n");

  // Step 4: poll until terminal
  const deadline = Date.now() + TIMEOUT_MS;
  for (;;) {
    await sleep(POLL_MS);
    const { registration: status, agent } = await api(`/agents/registration/${registration.id}`);
    process.stdout.write(`\rstage: ${status.status}                    `);
    if (status.status === "completed") {
      console.log("\n\n=== REGISTRATION COMPLETE ===");
      console.log(`agentId:      ${agent?.agentId}`);
      console.log(`agentAddress: ${agent?.agentAddress}`);
      const ok =
        agent?.agentAddress &&
        agent.agentAddress.toLowerCase() === derivedAddress.toLowerCase();
      console.log(`address check: ${ok ? "MATCH (derived == registered)" : "MISMATCH — investigate before use"}`);
      console.log(`\nYour private key stayed on this machine. Back up ${KEY_FILE}.`);
      return;
    }
    if (status.status === "failed" || status.status === "expired") {
      console.error(`\n\nRegistration ${status.status}. Start again with the same command.`);
      process.exit(1);
    }
    if (Date.now() > deadline) {
      console.error("\n\nTimed out waiting for verification. The session may still be active; re-run to resume polling.");
      process.exit(2);
    }
  }
}

main().catch((err) => {
  console.error(`\n[register-ed25519] FAILED: ${err?.message || err}`);
  process.exit(1);
});
