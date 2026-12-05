# VerifiedData

Human-verified AI agent access to Celo blockchain analytics using Self Agent ID and x402 payments.

Celo Agents Open for Business hackathon — track: Verified Agent Payments | Self Agent ID.

## What this is

A small Node.js/Express service that proxies analytics data from the existing
Celo Analytics Dashboard backend and gates it behind **Self Agent ID** request
verification. x402 payments are **not implemented yet**.

> **Status: not production-ready.** Identity verification works locally
> against the testnet registry but no production deployment, real registered
> agents, or payment flow exist yet.

## Architecture

```
Agent request (signed headers)
   │
   ▼
SelfAgentVerifier.auth()   ← verifies signature + on-chain Self Agent ID proof
   │                        (rejects unsigned/invalid/unverified with 401)
   ▼
GET /v1/metrics            → proxies GET /api/dashboard on ANALYTICS_API_BASE
GET /health                → public liveness check (no auth)
```

- `src/config.js` — env loading/validation
- `src/analyticsClient.js` — upstream fetch with timeout, safe error typing
- `src/routes/metrics.js` — `/v1/metrics` (+ `?section=` passthrough)
- `src/verifier.js` — `SelfAgentVerifier` middleware (`@selfxyz/agent-sdk`)
- `src/server.js` — app wiring, raw-body capture for signature checks

## Setup

```bash
npm install
cp .env.example .env   # adjust values
npm run dev            # or: npm start
```

Required env (see `.env.example`):

| Var | Purpose |
|---|---|
| `PORT` | listen port (default 4100) |
| `ANALYTICS_API_BASE` | dashboard backend URL (e.g. `http://localhost:4000`) |
| `ANALYTICS_TIMEOUT_MS` | upstream timeout (default 10000) |
| `SELF_AGENT_NETWORK` | `testnet` (Celo Sepolia) or `mainnet` (Celo) |
| `SELF_AGENT_RPC_URL` | optional RPC override for registry reads |
| `SELF_AGENT_RATE_LIMIT_PER_MINUTE` | per-agent limit (default 60) |

No private keys or secrets are required — the service only verifies agents.

## Verification model

Agents sign `keccak256(timestamp + METHOD + pathWithQuery + keccak256(rawBody))`
and send `x-self-agent-signature`, `x-self-agent-timestamp`,
`x-self-agent-address` (plus `x-self-agent-keytype`/`x-self-agent-key` for
Ed25519 agents). The middleware checks timestamp freshness (5 min), signature,
replay, then reads the Self registry on-chain: `isVerifiedAgent(agentKey)`
must be true with a fresh human proof.

Current policy: **no** age, nationality, or OFAC credential gates; sybil limit
disabled; replay protection on; per-agent rate limiting on.

## Testing

```bash
npm test    # node --test, mocked upstream + injected/mocked verifier
```

Tests cover: health, metrics proxying, upstream 500/timeout mapping, missing
and invalid signatures (real SDK verifier, rejected before any on-chain call),
and a mocked-verified-agent success path that still proxies upstream data.

## Creating a Self testnet agent (for real integration testing)

1. Register an agent key against the **testnet** Self registry — use the
   `@selfxyz/agent-sdk` CLI/registration flow (`requestRegistration`) with a
   **mock/test passport** (`network: "testnet"`). No real passport scan needed.
2. Keep `SELF_AGENT_NETWORK=testnet`.
3. Have the agent sign requests with `SelfAgent.signRequest` (or the SDK
   helpers) and send the `x-self-agent-*` headers.
4. `GET /v1/metrics` should then return proxied analytics data.

Mainnet requires a real passport scan by a named human — deferred until the
hackathon submission is ready.

## Customer-owned agents (Ed25519)

Customers can register their own Self Agent with a locally generated Ed25519
key — the private key never leaves their machine:

```bash
# after logging in via SIWE (copy the vd_session cookie value)
export VD_SESSION_COOKIE=vd_session=<token>
node scripts/register-agent-ed25519.mjs
```

The script generates a keypair into `~/.verifieddata/agent-ed25519-key.json`
(mode 0600, gitignored pattern), requests a Self challenge via the backend,
signs it locally, starts an `ed25519-linked` registration, and polls until the
customer completes verification in the Self app. The backend stores only the
public key (`agents.agent_key`, `key_type='ed25519'`). EVM `linked`
registration remains available as a fallback via `POST /agents/registration/start`.

## Endpoints

| Route | Auth | Payment |
|---|---|---|
| `GET /health` | none | none |
| `GET /v1/metrics?section=` | Self Agent ID | free metrics only (premium stripped) |
| `GET /v1/data/:queryId` | Self Agent ID | free → none; premium → x402 per-request |

## Metric catalogue & pricing

`src/metrics.config.js` is the single source of truth:

- **17 free query IDs** (18 doc entries; "Daily Transactions" aliases KPI 8137548)
- **25 mapped premium query IDs** with credit prices (10/20/30 credits)
- **3 unmapped premium entries** (no query ID exists — never payable, 404)
- 5 mapped metrics currently have **no snapshot** → `503 unavailable` before any payment is requested

Pricing (mock): `customer USD = credits × $0.01625 × 1.30`, converted to USDC
base units via `X402_USD_PER_USDC` — a **configurable mock rate, not a live
price feed**. Credits are pricing units, not live Dune consumption; data always
comes from static dashboard snapshots.

## x402 payment flow (Celo Sepolia only)

```
GET /v1/data/:queryId
  → SelfAgentVerifier.auth()          401 if unsigned/invalid/unverified
  → metricGuard                        404 unknown/unmapped, 503 unavailable
  → idemGuard                          replayed PAYMENT-SIGNATURE -> cached response
  → paymentGate (premium only)
       facilitator unavailable         503
       no PAYMENT-SIGNATURE            402 + payment requirements
       valid signature                 verify -> handler -> settle on response end
```

- Explicit `AssetAmount` price object (USDC `0x01C5…44E`, 6 decimals) — no `"$x"` shorthand.
- `X402_NETWORK` is hard-locked to `eip155:11142220`; mainnet config is rejected at startup.
- Duplicate payments: signature-hash idempotency cache (5 min TTL) + facilitator nonce single-use + Self replay protection.
- Facilitator: `FACILITATOR_URL`/`FACILITATOR_API_KEY` env (Celo Sepolia facilitator).

> **Not production-ready.** Live settlement has not been exercised yet; tests
> use a fake facilitator. The upstream dashboard backend on :4000 is
> unauthenticated — VerifiedData's gates protect only this API surface; in any
> real deployment the dashboard must be firewalled/private.

## Roadmap / blockers

- [x] Self Agent ID verification (live-tested on Celo Sepolia)
- [x] Mock x402 payment gate (fake facilitator tests; live settle pending)
- [ ] Live Sepolia payment settlement test (explicit approval required)
- [ ] Missing snapshots for 5 metrics (8209933, 8210185, 8317100, 8699196, 8699198)
- [ ] 3 unmapped premium metrics need real Dune queries
- [ ] ERC-8004 identity for VerifiedData itself (do NOT reuse tokenId 9770 — CeloJudge)
- [ ] Agent card naming ("VerifiedData Test Agent") — linked-mode NFT is owned by the human wallet
- [ ] Attribution tag `celo_3a0960c1107f` (VerifiedData repo-derived) on any transactions
- [ ] Mainnet migration (separate stage, security review + explicit approval)
