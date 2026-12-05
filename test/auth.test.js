import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { SiweMessage } from "siwe";
import { eq, inArray } from "drizzle-orm";

// Env must be set before importing config/server (config reads process.env once).
process.env.PORT = "4103";
process.env.ANALYTICS_TIMEOUT_MS = "400";
process.env.SELF_AGENT_NETWORK = "testnet";
process.env.SIWE_DOMAIN = "localhost:4100";
process.env.SIWE_URI = "http://localhost:4100";
process.env.SIWE_CHAIN_ID = "11142220";

// Resolve config at module load so the skip flag is correct up front.
const { config: appConfig } = await import("../src/config.js");
const hasDb = Boolean(appConfig.databaseUrl);

let handle;
let app;
let server;
let baseUrl;
const createdCustomerIds = [];

function cookieFrom(res) {
  const sc = res.headers.get("set-cookie") || "";
  const m = sc.match(/vd_session=([^;]+)/);
  return m ? `vd_session=${m[1]}` : null;
}

async function getNonce() {
  const r = await fetch(`${baseUrl}/auth/nonce`);
  assert.equal(r.status, 200);
  return (await r.json()).nonce;
}

function buildSiwe(account, { domain, uri, chainId, nonce, expirationTime } = {}) {
  return new SiweMessage({
    domain: domain ?? "localhost:4100",
    address: account.address,
    statement: "Sign in to VerifiedData",
    uri: uri ?? "http://localhost:4100",
    version: "1",
    chainId: chainId ?? 11142220,
    nonce,
    issuedAt: new Date().toISOString(),
    ...(expirationTime ? { expirationTime } : {}),
  });
}

async function signSiwe(account, siwe) {
  const signature = await account.signMessage({ message: siwe.prepareMessage() });
  return { message: siwe.prepareMessage(), signature };
}

async function verify(siweFields, account) {
  const nonce = siweFields.nonce ?? (await getNonce());
  const siwe = buildSiwe(account, { ...siweFields, nonce });
  const { message, signature } = await signSiwe(account, siwe);
  return fetch(`${baseUrl}/auth/verify`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ message, signature }),
  });
}

before(async () => {
  if (!hasDb) return;

  const { createDb, schema } = await import("../src/db/index.js");
  handle = createDb();
  const { createApp } = await import("../src/server.js");
  const agentAuth = (_req, _res, next) => next(); // auth routes don't need Self auth
  app = createApp({ agentAuth, db: handle.db });
  await new Promise((r) => {
    server = app.listen(0, "127.0.0.1", r);
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (createdCustomerIds.length && handle) {
    const { schema } = await import("../src/db/index.js");
    const { inArray } = await import("drizzle-orm");
    await handle.db.delete(schema.authSessions).where(inArray(schema.authSessions.customerId, createdCustomerIds));
    await handle.db.delete(schema.customers).where(inArray(schema.customers.id, createdCustomerIds));
  }
  if (server) await new Promise((r) => server.close(r));
  if (handle) await handle.close();
});

const dbTest = { skip: !hasDb };

test("GET /auth/nonce returns a fresh nonce", dbTest, async () => {
  const r = await fetch(`${baseUrl}/auth/nonce`);
  assert.equal(r.status, 200);
  const body = await r.json();
  assert.equal(body.ok, true);
  assert.match(body.nonce, /^[0-9a-f]{48}$/);
  assert.ok(Date.parse(body.expiresAt) > Date.now());
});

test("full SIWE login: creates customer, sets cookie, /auth/me works", dbTest, async () => {
  const account = privateKeyToAccount(generatePrivateKey());
  const res = await verify({}, account);
  assert.equal(res.status, 200, await res.clone().text());
  const body = await res.json();
  assert.equal(body.ok, true);
  createdCustomerIds.push(body.customer.id);

  // wallet stored lowercase regardless of signature-case input
  assert.equal(body.customer.walletAddress, account.address.toLowerCase());

  const cookie = cookieFrom(res);
  assert.ok(cookie, "Set-Cookie must contain vd_session");
  const me = await fetch(`${baseUrl}/auth/me`, { headers: { cookie } });
  assert.equal(me.status, 200);
  const meBody = await me.json();
  assert.equal(meBody.customer.id, body.customer.id);
});

test("second login with same wallet reuses the same customer", dbTest, async () => {
  const account = privateKeyToAccount(generatePrivateKey());
  const r1 = await verify({}, account);
  const c1 = (await r1.json()).customer;
  createdCustomerIds.push(c1.id);
  const r2 = await verify({}, account);
  const c2 = (await r2.json()).customer;
  assert.equal(c2.id, c1.id, "same wallet must map to one customer");
});

test("invalid signature -> 401", dbTest, async () => {
  const account = privateKeyToAccount(generatePrivateKey());
  const other = privateKeyToAccount(generatePrivateKey());
  const nonce = await getNonce();
  const siwe = buildSiwe(account, { nonce });
  const { message } = await signSiwe(other, siwe); // signed by wrong key
  const signature = await other.signMessage({ message });
  const r = await fetch(`${baseUrl}/auth/verify`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ message, signature }),
  });
  assert.equal(r.status, 401);
});

test("unknown and expired nonces -> 401", dbTest, async () => {
  const account = privateKeyToAccount(generatePrivateKey());

  // completely unknown nonce
  const siweBad = buildSiwe(account, { nonce: "f".repeat(48) });
  const { message: m1, signature: s1 } = await signSiwe(account, siweBad);
  let r = await fetch(`${baseUrl}/auth/verify`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ message: m1, signature: s1 }),
  });
  assert.equal(r.status, 401);

  // expired nonce row inserted directly
  const { createDb, schema } = await import("../src/db/index.js");
  const h2 = createDb();
  const expiredNonce = "e".repeat(48);
  await h2.db.insert(schema.authNonces).values({
    nonce: expiredNonce,
    expiresAt: new Date(Date.now() - 1000),
  });
  const siweExp = buildSiwe(account, { nonce: expiredNonce });
  const { message: m2, signature: s2 } = await signSiwe(account, siweExp);
  r = await fetch(`${baseUrl}/auth/verify`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ message: m2, signature: s2 }),
  });
  assert.equal(r.status, 401);
  await h2.db.delete(schema.authNonces).where(eq(schema.authNonces.nonce, expiredNonce));
  await h2.close();
});

test("wrong domain -> 401", dbTest, async () => {
  const account = privateKeyToAccount(generatePrivateKey());
  const r = await verify({ domain: "evil.example.com" }, account);
  assert.equal(r.status, 401);
});

test("wrong chainId -> 401", dbTest, async () => {
  const account = privateKeyToAccount(generatePrivateKey());
  const r = await verify({ chainId: 1 }, account);
  assert.equal(r.status, 401);
});

test("expired SIWE message -> 401", dbTest, async () => {
  const account = privateKeyToAccount(generatePrivateKey());
  const r = await verify(
    { expirationTime: new Date(Date.now() - 60_000).toISOString() },
    account
  );
  assert.equal(r.status, 401);
});

test("nonce is single-use: consumed nonce cannot verify twice", dbTest, async () => {
  const account = privateKeyToAccount(generatePrivateKey());
  const nonce = await getNonce();
  const siwe = buildSiwe(account, { nonce });
  const { message, signature } = await signSiwe(account, siwe);
  const post = () =>
    fetch(`${baseUrl}/auth/verify`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message, signature }),
    });
  const r1 = await post();
  assert.equal(r1.status, 200);
  const body = await r1.json();
  createdCustomerIds.push(body.customer.id);
  const r2 = await post();
  assert.equal(r2.status, 401, "reused nonce must be rejected");
});

test("unauthenticated /auth/me -> 401; logout revokes session", dbTest, async () => {
  // no cookie at all
  let r = await fetch(`${baseUrl}/auth/me`);
  assert.equal(r.status, 401);

  // login then logout then me again
  const account = privateKeyToAccount(generatePrivateKey());
  const login = await verify({}, account);
  const body = await login.json();
  createdCustomerIds.push(body.customer.id);
  const cookie = cookieFrom(login);
  assert.ok(cookie);

  r = await fetch(`${baseUrl}/auth/logout`, {
    method: "POST",
    headers: { cookie },
  });
  assert.equal(r.status, 200);

  r = await fetch(`${baseUrl}/auth/me`, { headers: { cookie } });
  assert.equal(r.status, 401, "revoked session must not authenticate");
});
