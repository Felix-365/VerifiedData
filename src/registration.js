import { config } from "./config.js";

/**
 * Self Agent ID registration provider.
 *
 * Wraps the hosted REST API (agent-api.self.xyz by default) directly rather
 * than the SDK's session objects, because the session token ROTATES on every
 * status poll and the server must persist the latest token in
 * registration_sessions to resume polling across requests.
 *
 * Endpoints (mirroring @selfxyz/agent-sdk registration-flow.js):
 *   POST {apiBase}/api/agent/register        -> start a "linked" session
 *   GET  {apiBase}/api/agent/register/status -> poll (Bearer token, rotates)
 *   GET  {apiBase}/api/agent/info/{chain}/{id}-> verify a completed agent
 *
 * The agent private key is NEVER requested or stored here (see report:
 * key custody is a pending product decision).
 */

const CHAIN_IDS = { mainnet: 42220, testnet: 11142220 };
const REQUEST_TIMEOUT_MS = 15_000;

export class RegistrationProviderError extends Error {
  constructor(message, status) {
    super(message);
    this.name = "RegistrationProviderError";
    this.status = status;
  }
}

async function apiFetch(url, init = {}) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(url, { ...init, signal: ctrl.signal });
    const body = await res.json().catch(() => null);
    if (!res.ok) {
      const msg =
        body && typeof body.error === "string" ? body.error : `HTTP ${res.status}`;
      throw new RegistrationProviderError(msg, res.status);
    }
    return body;
  } finally {
    clearTimeout(t);
  }
}

/**
 * @param {object} [opts]
 * @param {string} [opts.apiBase]  defaults to config.selfAgentApiBase
 * @param {string} [opts.network]  "testnet" | "mainnet" (config.selfAgentNetwork)
 */
export function createSelfRegistrationProvider({ apiBase, network } = {}) {
  const base = (apiBase ?? config.selfAgentApiBase).replace(/\/+$/, "");
  const net = network ?? config.selfAgentNetwork;
  const chainId = CHAIN_IDS[net];
  if (!chainId) throw new Error(`unsupported Self network: ${net}`);

  return {
    /**
     * Start a linked registration for a human wallet.
     * Returns the raw session fields; the caller persists selfSessionToken.
     */
    async start({ humanAddress }) {
      const data = await apiFetch(`${base}/api/agent/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "linked", network: net, humanAddress }),
      });
      return {
        sessionToken: data.sessionToken,
        stage: data.stage,
        deepLink: data.deepLink,
        scanUrl: data.scanUrl,
        agentAddress: data.agentAddress,
        expiresAt: data.expiresAt,
        humanInstructions: Array.isArray(data.humanInstructions) ? data.humanInstructions : [],
      };
    },

    /**
     * Step 1 of ed25519-linked registration: fetch the challenge the agent's
     * Ed25519 key must sign. The backend only ever sees the PUBLIC key and the
     * human wallet — never private key material.
     */
    async getEd25519Challenge({ pubkey, humanAddress }) {
      return apiFetch(`${base}/api/agent/register/ed25519-challenge`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pubkey, network: net, humanAddress }),
      });
    },

    /**
     * Start an ed25519-linked registration. ed25519Signature must be the
     * 128-hex Ed25519 signature over the 32 raw bytes of the challengeHash
     * returned by getEd25519Challenge (produced client-side by the customer).
     */
    async startEd25519({ humanAddress, pubkey, signature }) {
      const data = await apiFetch(`${base}/api/agent/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mode: "ed25519-linked",
          network: net,
          humanAddress,
          ed25519Pubkey: pubkey,
          ed25519Signature: signature,
        }),
      });
      return {
        sessionToken: data.sessionToken,
        stage: data.stage,
        deepLink: data.deepLink,
        scanUrl: data.scanUrl,
        agentAddress: data.agentAddress,
        expiresAt: data.expiresAt,
        humanInstructions: Array.isArray(data.humanInstructions) ? data.humanInstructions : [],
      };
    },

    /**
     * Export the generated agent private key for an EVM-mode registration
     * (linked / wallet-free / privy / smartwallet). Requires the LATEST
     * rotated session token — the one returned by the status poll that
     * observed "completed". Self allows repeats for ~30 minutes after
     * completion and does not rotate or invalidate the key on export.
     * Ed25519 sessions have no exportable key (the agent holds its own).
     * The returned key must never be logged or persisted server-side.
     */
    async exportKey({ sessionToken }) {
      const data = await apiFetch(`${base}/api/agent/register/export`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${sessionToken}`,
        },
        body: JSON.stringify({ token: sessionToken }),
      });
      return typeof data?.privateKey === "string" ? data.privateKey : null;
    },

    /**
     * Poll a session once. Returns { stage, sessionToken, agentId?, agentAddress?, proofExpiresAt? }.
     * stage is the raw Self stage string; HTTP 410 -> stage "expired".
     */
    async poll({ sessionToken }) {
      try {
        const data = await apiFetch(`${base}/api/agent/register/status`, {
          headers: { Authorization: `Bearer ${sessionToken}` },
        });
        return {
          stage: data.stage,
          sessionToken: data.sessionToken ?? sessionToken,
          agentId: data.agentId,
          agentAddress: data.agentAddress,
          proofExpiresAt: data.proofExpiresAt ?? null,
        };
      } catch (err) {
        if (err instanceof RegistrationProviderError && err.status === 410) {
          return { stage: "expired", sessionToken };
        }
        throw err;
      }
    },

    /**
     * Verify a completed agent against the public query API before we record
     * it. Returns { agentId, agentAddress, proofExpiresAt } or throws.
     */
    async verifyCompletion({ agentId, agentAddress }) {
      const info = await apiFetch(`${base}/api/agent/info/${chainId}/${agentId}`);
      const expected = String(agentAddress).toLowerCase();
      if (!info || String(info.agentAddress).toLowerCase() !== expected) {
        throw new RegistrationProviderError("agent address mismatch on completion", 502);
      }
      return {
        agentId: info.agentId ?? agentId,
        agentAddress: info.agentAddress,
        proofExpiresAt: info.proofExpiresAt ?? null,
      };
    },
  };
}
