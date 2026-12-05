import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";

// 32-byte test key (64 hex). Set before config import.
process.env.SELF_SESSION_ENCRYPTION_KEY = "ab".repeat(32);
// Tests exercise compat mode explicitly; pin strict off so a real .env value
// cannot leak in (dotenv does not override already-set vars).
process.env.SELF_SESSION_ENCRYPTION_STRICT = "false";

const { config } = await import("../src/config.js");
const { encryptToken, decryptToken, isEncryptedToken, SessionEncryptionError } =
  await import("../src/sessionEncryption.js");

test("encrypt/decrypt round trip", () => {
  const token = "rotating-session-token-abc123";
  const stored = encryptToken(token);
  assert.ok(isEncryptedToken(stored));
  assert.ok(stored.startsWith("enc:v1:"));
  assert.notEqual(stored, token);
  assert.ok(!stored.includes(token), "ciphertext must not contain plaintext");
  assert.equal(decryptToken(stored), token);
});

test("same token encrypts to different ciphertexts (fresh IV)", () => {
  const a = encryptToken("same-token");
  const b = encryptToken("same-token");
  assert.notEqual(a, b);
  assert.equal(decryptToken(a), "same-token");
  assert.equal(decryptToken(b), "same-token");
});

test("wrong key fails authentication safely", () => {
  // Craft a valid enc:v1 blob under a DIFFERENT key.
  const otherKey = crypto.randomBytes(32);
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", otherKey, iv);
  const ct = Buffer.concat([c.update("secret-token", "utf8"), c.final()]);
  const forged =
    "enc:v1:" + iv.toString("base64url") + "." + c.getAuthTag().toString("base64url") + "." + ct.toString("base64url");
  assert.throws(() => decryptToken(forged), SessionEncryptionError);
});

test("tampered ciphertext or tag is rejected", () => {
  const stored = encryptToken("token");
  const parts = stored.split(".");
  // flip a character in the ciphertext segment
  const ct = parts[2];
  const tampered =
    parts[0] + "." + parts[1] + "." + (ct[0] === "A" ? "B" : "A") + ct.slice(1);
  assert.throws(() => decryptToken(tampered), SessionEncryptionError);
  // tamper the tag
  const tag = parts[1];
  const tamperedTag =
    parts[0] + "." + (tag[0] === "A" ? "B" : "A") + tag.slice(1) + "." + ct;
  assert.throws(() => decryptToken(tamperedTag), SessionEncryptionError);
});

test("malformed ciphertext formats are rejected", () => {
  for (const bad of [
    "enc:v1:",
    "enc:v1:only.one",
    "enc:v1:a.b.c.d",
    "enc:v1:!!!.!!!.!!!",
    "enc:v1:AAAA.BBBB", // decodes but wrong lengths
  ]) {
    assert.throws(() => decryptToken(bad), SessionEncryptionError, bad);
  }
});

test("unsupported version is rejected, not treated as plaintext", () => {
  assert.throws(() => decryptToken("enc:v2:AAAA.BBBB.CCCC"), /unsupported ciphertext version/);
  assert.throws(() => decryptToken("enc:v99:x.y.z"), /unsupported ciphertext version/);
});

test("missing encryption key fails safely", () => {
  const saved = config.selfSessionEncryptionKey;
  config.selfSessionEncryptionKey = null;
  try {
    assert.throws(() => encryptToken("x"), /not configured/);
    // legacy plaintext still decrypts (passthrough) even without a key
    assert.equal(decryptToken("legacy-plain-token"), "legacy-plain-token");
  } finally {
    config.selfSessionEncryptionKey = saved;
  }
});

test("invalid key material fails safely", () => {
  const saved = config.selfSessionEncryptionKey;
  config.selfSessionEncryptionKey = "zz".repeat(32); // not hex -> decodes empty
  try {
    assert.throws(() => encryptToken("x"), SessionEncryptionError);
  } finally {
    config.selfSessionEncryptionKey = saved;
  }
  config.selfSessionEncryptionKey = "ab".repeat(16); // only 16 bytes
  try {
    assert.throws(() => encryptToken("x"), /32 bytes/);
  } finally {
    config.selfSessionEncryptionKey = saved;
  }
});

test("strict mode rejects plaintext passthrough (downgrade protection)", () => {
  const savedStrict = config.selfSessionEncryptionStrict;
  config.selfSessionEncryptionStrict = true;
  try {
    // valid ciphertext still works
    const stored = encryptToken("token");
    assert.equal(decryptToken(stored), "token");
    // legacy plaintext is now rejected — corruption can't hide as plaintext
    assert.throws(() => decryptToken("legacy-plain-token"), /not in the encrypted format/);
    // unsupported versions still rejected
    assert.throws(() => decryptToken("enc:v2:a.b.c"), /unsupported ciphertext version/);
  } finally {
    config.selfSessionEncryptionStrict = savedStrict;
  }
  // compat mode restored: plaintext passes through again
  assert.equal(decryptToken("legacy-plain-token"), "legacy-plain-token");
});

test("encryptToken rejects empty/non-string input", () => {
  assert.throws(() => encryptToken(""), SessionEncryptionError);
  assert.throws(() => encryptToken(null), SessionEncryptionError);
});
