import "dotenv/config";

const port = Number(process.env.PORT || 4100);
if (!Number.isInteger(port) || port <= 0 || port > 65535) {
  throw new Error("PORT must be an integer between 1 and 65535");
}

const analyticsApiBase = (process.env.ANALYTICS_API_BASE || "http://localhost:4000").replace(/\/+$/, "");
let parsedBase;
try {
  parsedBase = new URL(analyticsApiBase);
} catch {
  throw new Error("ANALYTICS_API_BASE must be a valid http(s) URL");
}
if (parsedBase.protocol !== "http:" && parsedBase.protocol !== "https:") {
  throw new Error("ANALYTICS_API_BASE must use http or https");
}

const timeoutMs = Number(process.env.ANALYTICS_TIMEOUT_MS || 10000);
if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
  throw new Error("ANALYTICS_TIMEOUT_MS must be a positive integer");
}

// Self Agent ID verification. "testnet" = Celo Sepolia, "mainnet" = Celo.
// The service only VERIFIES agents — it never needs a private key.
const selfAgentNetwork = process.env.SELF_AGENT_NETWORK || "testnet";
if (selfAgentNetwork !== "mainnet" && selfAgentNetwork !== "testnet") {
  throw new Error("SELF_AGENT_NETWORK must be 'mainnet' or 'testnet'");
}

// Optional RPC override for registry reads (defaults to the network's public RPC).
const selfAgentRpcUrl = process.env.SELF_AGENT_RPC_URL || "";
if (selfAgentRpcUrl) {
  try {
    const u = new URL(selfAgentRpcUrl);
    if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("bad protocol");
  } catch {
    throw new Error("SELF_AGENT_RPC_URL must be a valid http(s) URL");
  }
}

const selfAgentRateLimitPerMinute = Number(process.env.SELF_AGENT_RATE_LIMIT_PER_MINUTE || 60);
if (!Number.isInteger(selfAgentRateLimitPerMinute) || selfAgentRateLimitPerMinute <= 0) {
  throw new Error("SELF_AGENT_RATE_LIMIT_PER_MINUTE must be a positive integer");
}

// Self Agent ID REST API base (registration sessions). Defaults to the hosted
// API; SELF_AGENT_API_BASE is also honored by the SDK's own helpers.
const selfAgentApiBase = (process.env.SELF_AGENT_API_BASE || "https://agent-api.self.xyz").replace(/\/+$/, "");
try {
  const u = new URL(selfAgentApiBase);
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("bad protocol");
} catch {
  throw new Error("SELF_AGENT_API_BASE must be a valid http(s) URL");
}

// --- x402 payments (Celo Sepolia only for this stage) ---
// Stage 4 is hard-locked to testnet: any other network id is a config error,
// so a stray mainnet value can never silently take payments on mainnet.
const X402_SEPOLIA_NETWORK = "eip155:11142220";
const x402Network = process.env.X402_NETWORK || X402_SEPOLIA_NETWORK;
if (x402Network !== X402_SEPOLIA_NETWORK) {
  throw new Error(`X402_NETWORK must be ${X402_SEPOLIA_NETWORK} (Celo Sepolia) for this stage`);
}

const x402Asset = process.env.X402_ASSET || "0x01C5C0122039549AD1493B8220cABEdD739BC44E";
if (!/^0x[0-9a-fA-F]{40}$/.test(x402Asset)) {
  throw new Error("X402_ASSET must be a 0x-prefixed 20-byte address");
}

const x402PayTo = process.env.X402_PAY_TO || "";
if (x402PayTo && !/^0x[0-9a-fA-F]{40}$/.test(x402PayTo)) {
  throw new Error("X402_PAY_TO must be a 0x-prefixed 20-byte address");
}

const facilitatorUrl = (process.env.FACILITATOR_URL || "").replace(/\/+$/, "");
const facilitatorApiKey = process.env.FACILITATOR_API_KEY || "";

// Mock USD->USDC conversion for the hackathon prototype. This is a
// CONFIGURABLE MOCK RATE, not a live price feed.
const x402UsdPerUsdc = Number(process.env.X402_USD_PER_USDC || 1);
if (!Number.isFinite(x402UsdPerUsdc) || x402UsdPerUsdc <= 0) {
  throw new Error("X402_USD_PER_USDC must be a positive number");
}

const x402Enabled = process.env.X402_ENABLED !== "false";
const x402Configured =
  x402Enabled && Boolean(facilitatorUrl && facilitatorApiKey && x402PayTo);

// --- PostgreSQL (optional) ---
// DATABASE_URL is OPTIONAL: when unset, DB-backed features stay disabled and
// the service behaves exactly as before. Only the connection string is
// validated here — never logged, and error messages never echo credentials.
const databaseUrl = process.env.DATABASE_URL || "";
if (databaseUrl) {
  let u;
  try {
    u = new URL(databaseUrl);
  } catch {
    throw new Error("DATABASE_URL must be a valid PostgreSQL connection URL");
  }
  if (u.protocol !== "postgresql:" && u.protocol !== "postgres:") {
    throw new Error("DATABASE_URL must use the postgresql:// or postgres:// scheme");
  }
  if (!u.hostname || !u.pathname || u.pathname === "/") {
    throw new Error("DATABASE_URL must include a host and database name");
  }
}

// --- Wallet (SIWE) authentication ---
// EIP-4361 domain/URI the frontend signs against, and the chain the session
// is bound to. Defaults target Celo Sepolia for development; never auto-mainnet.
const siweDomain = process.env.SIWE_DOMAIN || "localhost:4100";
const siweUri = process.env.SIWE_URI || "http://localhost:4100";
const siweChainId = Number(process.env.SIWE_CHAIN_ID || 11142220);
if (!Number.isInteger(siweChainId) || siweChainId <= 0) {
  throw new Error("SIWE_CHAIN_ID must be a positive integer");
}

// Session lifetime and cookie flags. Secure cookies default on only in
// production so local http://localhost development keeps working.
const authSessionTtlHours = Number(process.env.AUTH_SESSION_TTL_HOURS || 168);
if (!Number.isFinite(authSessionTtlHours) || authSessionTtlHours <= 0) {
  throw new Error("AUTH_SESSION_TTL_HOURS must be a positive number");
}
const authCookieSecure =
  process.env.AUTH_COOKIE_SECURE !== undefined
    ? process.env.AUTH_COOKIE_SECURE === "true"
    : process.env.NODE_ENV === "production";

// --- Self registration session-token encryption (optional but required for /agents) ---
// AES-256-GCM key as 64 hex chars (32 bytes). Generate with:
//   node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
// When unset, DB-backed agent registration routes fail safe (503); the rest
// of the service is unaffected.
const selfSessionEncryptionKey = process.env.SELF_SESSION_ENCRYPTION_KEY || "";
if (selfSessionEncryptionKey && !/^[0-9a-fA-F]{64}$/.test(selfSessionEncryptionKey)) {
  throw new Error("SELF_SESSION_ENCRYPTION_KEY must be 64 hex chars (32 bytes)");
}

// Strict mode: when true, decryptToken rejects ANY value that is not enc:v1
// ciphertext — closing the plaintext-passthrough downgrade path. Enable only
// after scripts/encrypt-session-tokens.mjs --apply has converted all rows.
const selfSessionEncryptionStrict = process.env.SELF_SESSION_ENCRYPTION_STRICT === "true";

export const config = {
  port,
  analyticsApiBase,
  analyticsTimeoutMs: timeoutMs,
  selfAgentNetwork,
  selfAgentRpcUrl,
  selfAgentRateLimitPerMinute,
  selfAgentApiBase,
  x402Network,
  x402Asset,
  x402PayTo,
  facilitatorUrl,
  facilitatorApiKey,
  x402UsdPerUsdc,
  x402Configured,
  databaseUrl: databaseUrl || null,
  siweDomain,
  siweUri,
  siweChainId,
  authSessionTtlHours,
  authCookieSecure,
  selfSessionEncryptionKey: selfSessionEncryptionKey || null,
  selfSessionEncryptionStrict,
};
