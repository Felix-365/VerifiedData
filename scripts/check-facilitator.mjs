#!/usr/bin/env node
/**
 * Pre-flight check: verifies the configured x402 facilitator actually supports
 * the selected payment network (and scheme) before you deploy or take payments.
 *
 *   node scripts/check-facilitator.mjs
 *
 * Reads the same env vars as the server (X402_NETWORK, FACILITATOR_URL,
 * FACILITATOR_API_KEY). Prints only network/scheme info — never the API key.
 * Exit 0 = supported, 1 = unsupported or unreachable.
 */
import { config } from "../src/config.js";

if (!config.facilitatorUrl) {
  console.error("FACILITATOR_URL is not set — nothing to check.");
  process.exit(1);
}

const headers = {
  Authorization: `Bearer ${config.facilitatorApiKey}`,
  "X-API-Key": config.facilitatorApiKey,
};

let res;
try {
  res = await fetch(`${config.facilitatorUrl}/supported`, { headers });
} catch (err) {
  console.error(`facilitator unreachable at ${config.facilitatorUrl}: ${err.message}`);
  process.exit(1);
}

if (!res.ok) {
  console.error(`facilitator /supported returned HTTP ${res.status}`);
  process.exit(1);
}

const body = await res.json().catch(() => null);
const kinds = Array.isArray(body?.kinds) ? body.kinds : [];
const kind = kinds.find(
  (k) => k?.network === config.x402Network && k?.scheme === "exact"
);

console.log(`facilitator : ${config.facilitatorUrl}`);
console.log(`network    : ${config.x402Network} (${config.x402NetworkLabel})`);
console.log(`asset      : ${config.x402Asset}`);
console.log(`kinds      : ${kinds.map((k) => `${k.scheme}@${k.network}`).join(", ") || "(none)"}`);

if (!kind) {
  console.error(
    `\nFAIL: facilitator does not list exact-scheme support for ${config.x402Network}.`
  );
  process.exit(1);
}

// When the facilitator declares supported assets for this network, the
// configured USDC must be among them. Absent asset info is tolerated (warn
// only) since not every facilitator populates `extra`.
const extra = kind.extra ?? {};
const declared = [
  ...(Array.isArray(extra.supportedAssets) ? extra.supportedAssets : []),
  ...(extra.defaultAsset ? [extra.defaultAsset] : []),
]
  .map((a) => (typeof a?.asset === "string" ? a.asset.toLowerCase() : null))
  .filter(Boolean);

if (declared.length > 0 && !declared.includes(config.x402Asset.toLowerCase())) {
  console.error(
    `\nFAIL: facilitator does not list ${config.x402Asset} as a supported asset on ${config.x402Network}.`
  );
  process.exit(1);
}
if (declared.length === 0) {
  console.log("note      : facilitator did not declare supported assets — asset check skipped");
}

console.log("\nOK: facilitator supports the selected network.");
