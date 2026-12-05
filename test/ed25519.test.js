import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { SiweMessage } from "siwe";
import { inArray } from "drizzle-orm";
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

process.env.PORT = "4105";
process.env.ANALYTICS_TIMEOUT_MS = "400";
process.env.SELF_AGENT_NETWORK = "testnet";
process.env.SIWE_DOMAIN = "localhost:4100";
process.env.SIWE_URI = "http://localhost:4100";
process.env.SIWE_CHAIN_ID = "11142220";
process.env.SELF_SESSION_ENCRYPTION_KEY = "ef".repeat(32);

const { config: appConfig } = await import("../src/config.js");
const hasDb = Boolean(appConfig.databaseUrl);

let handle;
let server;
let baseUrl;
const createdCustomerIds = [];

// ── unit tests (no DB needed) ────────────────────────────────────────────────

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

// ── API tests (need DB) ──────────────────────────────────────────────────────

function makeFakeProvider() {
  const sessions = new Map();
  let counter = 0;
  const sessionFields = (token, agentAddress, extra = {}) => ({
    sessionToken: token,
    stage: "qr-ready",
    deepLink: "self://verify?x=1",
    scanUrl: "https://self.xyz/qr.png",
    agentAddress,
    expiresAt: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
    humanInstructions: ["Scan"],
    ...extra,
  });
  return {
    sessions,
    challenges: [],
    async getEd25519Challenge({ pubkey, humanAddress }) {
      this.challenges.push({ pubkey, humanAddress });
      return { challengeHash: "0x" + "cd".repeat(32), nonce: "0" };
    },
    async start({ humanAddress }) {
      counter += 1;
      const token = `fake-evm-${counter}`;
      const agentAddress = `0x${(0xb000 + counter).toString(16).padStart(40, "0")}`;
      sessions.set(token, { stage: "awaiting_human", agentId: null, agentAddress, presetAgentId: 7000 + counter });
      return sessionFields(token, agentAddress);
    },
    async startEd25519({ humanAddress, pubkey, signature }) {
      counter += 1;
      const token = `fake-ed-${counter}`;
      const agentAddress = deriveAgentAddress(pubkey);
      sessions.set(token, {
        stage: "awaiting_human",
        agentId: null,
        agentAddress,
        presetAgentId: 8000 + counter,
        pubkey,
      });
      return sessionFields(token, agentAddress);
    },
    async poll({ sessionToken }) {
      const s = sessions.get(sessionToken);
      if (!s) throw new Error("unknown session token");
      const newToken = `${sessionToken}-r${++counter}`;
      sessions.delete(sessionToken);
      sessions.set(newToken, s);
      return {
        stage: s.stage,
        sessionToken: newToken,
        agentId: s.agentId ?? undefined,
        agentAddress: s.agentAddress,
        proofExpiresAt: null,
      };
    },
    async verifyCompletion({ agentId, agentAddress }) {
      return { agentId, agentAddress, proofExpiresAt: null };
    },
  };
}

function cookieFrom(res) {
  const m = (res.headers.get("set-cookie") || "").match(/vd_session=([^;]+)/);
  return m ? `vd_session=${m[1]}` : null;
}

async function login() {
  const account = privateKeyToAccount(generatePrivateKey());
  const nr = await fetch(`${baseUrl}/auth/nonce`);
  const { nonce } = await nr.json();
  const siwe = new SiweMessage({
    domain: "localhost:4100",
    address: account.address,
    statement: "Sign in to VerifiedData",
    uri: "http://localhost:4100",
    version: "1",
    chainId: 11142220,
    nonce,
    issuedAt: new Date().toISOString(),
  });
  const message = siwe.prepareMessage();
  const signature = await account.signMessage({ message });
  const res = await fetch(`${baseUrl}/auth/verify`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ message, signature }),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  createdCustomerIds.push(body.customer.id);
  return { cookie: cookieFrom(res), customer: body.customer };
}

const authed = (cookie, path, init = {}) =>
  fetch(`${baseUrl}${path}`, {
    ...init,
    headers: { cookie, "content-type": "application/json", ...(init.headers || {}) },
  });

let fake;

before(async () => {
  if (!hasDb) return;
  const { createDb } = await import("../src/db/index.js");
  handle = createDb();
  fake = makeFakeProvider();
  const { createApp } = await import("../src/server.js");
  const app = createApp({ agentAuth: (_q, _s, n) => n(), db: handle.db, registration: fake });
  await new Promise((r) => {
    server = app.listen(0, "127.0.0.1", r);
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (createdCustomerIds.length && handle) {
    const { schema } = await import("../src/db/index.js");
    await handle.db.delete(schema.agents).where(inArray(schema.agents.customerId, createdCustomerIds));
    await handle.db
      .delete(schema.registrationSessions)
      .where(inArray(schema.registrationSessions.customerId, createdCustomerIds));
    await handle.db.delete(schema.authSessions).where(inArray(schema.authSessions.customerId, createdCustomerIds));
    await handle.db.delete(schema.customers).where(inArray(schema.customers.id, createdCustomerIds));
  }
  if (server) await new Promise((r) => server.close(r));
  if (handle) await handle.close();
});

const dbTest = { skip: !hasDb };

async function ed25519Handshake(cookie) {
  const { secretKey, publicKey } = await generateKeyPair();
  const pubkey = publicKeyHex(publicKey);
  const ch = await authed(cookie, "/agents/registration/ed25519-challenge", {
    method: "POST",
    body: JSON.stringify({ pubkey }),
  });
  assert.equal(ch.status, 200, await ch.clone().text());
  const { challengeHash } = await ch.json();
  const signature = await signChallengeHash(secretKey, challengeHash);
  return { pubkey, signature, derived: deriveAgentAddress(publicKey) };
}

test("ed25519-challenge: unauthenticated -> 401", dbTest, async () => {
  const r = await fetch(`${baseUrl}/agents/registration/ed25519-challenge`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ pubkey: "ab".repeat(32) }),
  });
  assert.equal(r.status, 401);
});

test("ed25519-challenge: bad pubkey -> 400; privateKey field -> 400", dbTest, async () => {
  const { cookie } = await login();
  let r = await authed(cookie, "/agents/registration/ed25519-challenge", {
    method: "POST",
    body: JSON.stringify({ pubkey: "not-hex" }),
  });
  assert.equal(r.status, 400);
  r = await authed(cookie, "/agents/registration/ed25519-challenge", {
    method: "POST",
    body: JSON.stringify({ pubkey: "ab".repeat(32), privateKey: "deadbeef".repeat(8) }),
  });
  assert.equal(r.status, 400, "private key material must be rejected");
});

test("ed25519-challenge: valid pubkey returns challengeHash; human wallet never client-supplied", dbTest, async () => {
  const { cookie, customer } = await login();
  const { pubkey } = await ed25519Handshake(cookie);
  assert.equal(fake.challenges.at(-1).humanAddress, customer.walletAddress.toLowerCase());
  assert.equal(fake.challenges.at(-1).pubkey, pubkey);
});

test("start ed25519-linked: full flow creates agent with keyType/agentKey, derived address", dbTest, async () => {
  const { cookie, customer } = await login();
  const { pubkey, signature, derived } = await ed25519Handshake(cookie);

  const start = await authed(cookie, "/agents/registration/start", {
    method: "POST",
    body: JSON.stringify({ mode: "ed25519-linked", ed25519Pubkey: pubkey, ed25519Signature: signature }),
  });
  assert.equal(start.status, 201, await start.clone().text());
  const { registration } = await start.json();
  // agentAddress must equal the locally derived address
  assert.equal(registration.agentAddress.toLowerCase(), derived.toLowerCase());

  // complete it
  for (const sess of fake.sessions.values()) {
    if (sess.pubkey === pubkey) {
      sess.stage = "completed";
      sess.agentId = sess.presetAgentId;
    }
  }
  const done = await authed(cookie, `/agents/registration/${registration.id}`);
  const body = await done.json();
  assert.equal(body.registration.status, "completed");
  assert.equal(body.agent.keyType, "ed25519");
  assert.equal(body.agent.agentKey, pubkey);
  assert.equal(body.agent.agentAddress.toLowerCase(), derived.toLowerCase());
  assert.equal(body.agent.humanAddress, customer.walletAddress.toLowerCase());
});

test("start ed25519-linked: validation rejects bad/missing fields and privateKey", dbTest, async () => {
  const { cookie } = await login();
  const { pubkey, signature } = await ed25519Handshake(cookie);

  for (const body of [
    { mode: "ed25519-linked" }, // missing fields
    { mode: "ed25519-linked", ed25519Pubkey: "xyz", ed25519Signature: signature },
    { mode: "ed25519-linked", ed25519Pubkey: pubkey, ed25519Signature: "abc" },
    { mode: "ed25519-linked", ed25519Pubkey: pubkey, ed25519Signature: signature, privateKey: "ab".repeat(32) },
    { mode: "bogus" },
  ]) {
    const r = await authed(cookie, "/agents/registration/start", { method: "POST", body: JSON.stringify(body) });
    assert.equal(r.status, 400, `expected 400 for ${JSON.stringify(Object.keys(body))}`);
  }
});

test("EVM linked mode still works alongside ed25519", dbTest, async () => {
  const { cookie } = await login();
  const start = await authed(cookie, "/agents/registration/start", { method: "POST", body: "{}" });
  assert.equal(start.status, 201);
  for (const sess of fake.sessions.values()) {
    if (sess.agentAddress && !sess.pubkey && sess.stage === "awaiting_human") {
      sess.stage = "completed";
      sess.agentId = sess.presetAgentId;
    }
  }
  // find this customer's registration id — complete via status requires id; use start response
  const { registration } = await start.json();
  const done = await authed(cookie, `/agents/registration/${registration.id}`);
  const body = await done.json();
  assert.equal(body.agent.keyType, "secp256k1");
  assert.equal(body.agent.agentKey, null);
});
