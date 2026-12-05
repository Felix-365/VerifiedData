#!/usr/bin/env node
/**
 * Register a Self Agent ID testnet agent (linked mode).
 *
 * Usage: node scripts/register-agent.mjs
 *
 * - Calls the Self Agent ID REST API (agent-api.self.xyz) with network=testnet.
 * - Prints the deep link + QR URL for the human to scan in the Self app.
 * - Polls until the human completes verification, then exports the generated
 *   agent private key to .self/agent-key.json (NEVER printed to stdout).
 * - Writes progress to .self/registration-status.json.
 *
 * No wallet private key is needed or used. Any on-chain registration tx is
 * performed by the Self service flow, not by this script.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { requestRegistration } from "@selfxyz/agent-sdk";

const SELF_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", ".self");
mkdirSync(SELF_DIR, { recursive: true });

const HUMAN_ADDRESS = "0x9a44EC092Bc1Fb0B0AC9bF6E5687B1ef85Dd703c";
const AGENT_NAME = "VerifiedData Test Agent";

const statusFile = join(SELF_DIR, "registration-status.json");
const writeStatus = (s) => writeFileSync(statusFile, JSON.stringify(s, null, 2));
let currentStatus = {};

console.log(`[register] Requesting Self Agent ID session (testnet, linked mode)`);
console.log(`[register] humanAddress: ${HUMAN_ADDRESS}`);
console.log(`[register] intended agent name: ${AGENT_NAME} (set later via agent card; not part of registration API)`);

const session = await requestRegistration({
  mode: "linked",
  network: "testnet",
  humanAddress: HUMAN_ADDRESS,
});

currentStatus = {
  stage: session.stage,
  agentAddress: session.agentAddress,
  deepLink: session.deepLink,
  scanUrl: session.scanUrl,
  expiresAt: session.expiresAt,
  humanInstructions: session.humanInstructions,
  startedAt: new Date().toISOString(),
};
writeStatus(currentStatus);

console.log(`\n=== ACTION REQUIRED: complete human verification in the Self app ===\n`);
console.log(`Deep link (open on your phone):`);
console.log(`  ${session.deepLink}\n`);
console.log(`QR image URL (scan with phone camera):`);
console.log(`  ${session.scanUrl}\n`);
console.log(`Instructions:`);
for (const line of session.humanInstructions) console.log(`  - ${line}`);
console.log(`\nExpires: ${session.expiresAt}`);
console.log(`[register] Polling for completion (up to 30 min)...\n`);

try {
  const result = await session.waitForCompletion({ timeoutMs: 30 * 60 * 1000, pollIntervalMs: 5000 });
  const privateKey = await session.exportKey();

  // Persist secrets locally only — never print the key.
  writeFileSync(
    join(SELF_DIR, "agent-key.json"),
    JSON.stringify(
      {
        agentId: result.agentId,
        agentAddress: result.agentAddress,
        humanAddress: HUMAN_ADDRESS,
        network: "testnet",
        agentName: AGENT_NAME,
        privateKey, // local only, gitignored via .self/
        registeredAt: new Date().toISOString(),
      },
      null,
      2
    )
  );

  currentStatus = {
    ...currentStatus,
    stage: "completed",
    result: { agentId: result.agentId, agentAddress: result.agentAddress },
    completedAt: new Date().toISOString(),
  };
  writeStatus(currentStatus);

  console.log(`\n=== REGISTRATION COMPLETE ===`);
  console.log(`agentId:      ${result.agentId}`);
  console.log(`agentAddress: ${result.agentAddress}`);
  console.log(`Agent key saved to .self/agent-key.json (gitignored, never printed).`);
} catch (err) {
  currentStatus = { ...currentStatus, stage: "failed", error: String(err?.message || err), failedAt: new Date().toISOString() };
  writeStatus(currentStatus);
  console.error(`\n[register] FAILED: ${err?.message || err}`);
  process.exitCode = 1;
}
