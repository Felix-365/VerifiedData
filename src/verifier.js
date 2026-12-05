import { SelfAgentVerifier } from "@selfxyz/agent-sdk";
import { config } from "./config.js";

/**
 * Build the Express middleware that verifies Self Agent ID signed requests.
 *
 * Checks (in SDK order): timestamp freshness, signature recovery, replay,
 * on-chain registration + proof freshness in the SelfAgentRegistry, Self
 * proof provider, sybil limit, then per-agent rate limit.
 *
 * Policy choices:
 * - network: SELF_AGENT_NETWORK (testnet = Celo Sepolia for development)
 * - sybilLimit(0): no cap on agents per human; group by req.agent.nullifier
 *   downstream if needed. The registry itself caps at 10/human on mainnet.
 * - rateLimit: per-agent sliding window, in-memory (SELF_AGENT_RATE_LIMIT_PER_MINUTE)
 * - replayProtection: ON (SDK default) — duplicate signatures are rejected
 * - No age / nationality / OFAC credential gates (not required by the track)
 *
 * Returns 401 for missing/invalid/expired/replayed/unverified requests,
 * 429 when rate limited, 503 if the on-chain lookup fails, 500 if the raw
 * body is unavailable. Never invents custom signature checks.
 */
export function createAgentAuthMiddleware() {
  const builder = SelfAgentVerifier.create()
    .network(config.selfAgentNetwork)
    .sybilLimit(0)
    .rateLimit({ perMinute: config.selfAgentRateLimitPerMinute });

  if (config.selfAgentRpcUrl) {
    builder.rpc(config.selfAgentRpcUrl);
  }

  return builder.build().auth();
}
