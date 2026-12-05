// ERC-8004 agent identity metadata for VerifiedData itself (the service,
// not the customer Self agents). Served publicly at GET /agent.json and
// referenced as the agentURI in the Identity Registry register() call.
//
// Addresses verified against https://docs.celo.org/build-on-celo/build-with-ai/8004
// (Celo mainnet, chain id 42220).

export const ERC8004_IDENTITY_REGISTRY =
  "0x8004A169FB4a3325136EB29fA0ceB6D2e539a432";
export const ERC8004_CHAIN_ID = 42220;

// Set ERC8004_AGENT_ID in the environment after the register() transaction
// is mined and the returned agentId is known — no code change or rebuild
// needed. While unset the file is served WITHOUT `registrations`, matching
// the ERC-8004 publish-then-register-then-update flow. NEVER reuse agentId
// 9770 — that identity belongs to CeloJudge, a different project.
const envAgentId = process.env.ERC8004_AGENT_ID;
const parsedAgentId = envAgentId && /^\d+$/.test(envAgentId.trim()) ? Number(envAgentId.trim()) : null;
export const ERC8004_AGENT_ID =
  parsedAgentId != null && Number.isSafeInteger(parsedAgentId) ? parsedAgentId : null;

/**
 * Build the ERC-8004 registration-v1 document. `origin` is the public
 * scheme://host serving this API (derived from the request), so service
 * endpoints always point at the deployment the caller actually reached.
 */
export function agentMetadata(origin) {
  const base = String(origin ?? "").replace(/\/+$/, "");
  const meta = {
    type: "https://eips.ethereum.org/EIPS/eip-8004#registration-v1",
    name: "VerifiedData",
    description:
      "Paid, human-verified blockchain analytics for Celo. AI agents authenticate with a Self Agent ID (zero-knowledge proof of a unique human) and pay per premium metric over x402 stablecoin payments.",
    services: [
      { name: "web", endpoint: base },
      { name: "api", endpoint: `${base}/v1/metrics` },
    ],
    x402Support: true,
    active: true,
    supportedTrust: ["reputation"],
    external_links: [
      { platform: "github", url: "https://github.com/Felix-365/VerifiedData" },
    ],
  };
  if (ERC8004_AGENT_ID != null) {
    meta.registrations = [
      {
        agentId: ERC8004_AGENT_ID,
        agentRegistry: `eip155:${ERC8004_CHAIN_ID}:${ERC8004_IDENTITY_REGISTRY}`,
      },
    ];
  }
  return meta;
}
