import crypto from "node:crypto";
import { config } from "./config.js";

/**
 * Authenticated encryption for Self registration session tokens at rest.
 *
 * AES-256-GCM with a fresh random 12-byte IV per encryption. Stored format is
 * a single versioned string:
 *
 *   enc:v1:<iv_b64url>.<tag_b64url>.<ciphertext_b64url>
 *
 * The "enc:v1:" prefix makes encrypted vs legacy plaintext records
 * unambiguous: decryptToken() passes through anything without the prefix
 * (legacy plaintext rows keep working until optionally migrated).
 *
 * The key comes from SELF_SESSION_ENCRYPTION_KEY (64 hex chars = 32 bytes).
 * It is never logged, never stored in the database, and never hardcoded.
 * Missing/invalid configuration throws — callers must fail safely, never
 * fall back to plaintext.
 */

const VERSION = 1;
const PREFIX = `enc:v${VERSION}:`;
const VERSIONED_RE = /^enc:v(\d+):/;
const IV_BYTES = 12;
const KEY_BYTES = 32;

export class SessionEncryptionError extends Error {
  constructor(message) {
    super(message);
    this.name = "SessionEncryptionError";
  }
}

function getKey() {
  const hex = config.selfSessionEncryptionKey;
  if (!hex) {
    throw new SessionEncryptionError("SELF_SESSION_ENCRYPTION_KEY is not configured");
  }
  const key = Buffer.from(hex, "hex");
  if (key.length !== KEY_BYTES) {
    throw new SessionEncryptionError("SELF_SESSION_ENCRYPTION_KEY must decode to 32 bytes");
  }
  return key;
}

/** True when a stored value uses the encrypted format. */
export function isEncryptedToken(stored) {
  return typeof stored === "string" && stored.startsWith(PREFIX);
}

/**
 * Encrypt a plaintext session token for database storage.
 * @returns {string} versioned ciphertext — safe to persist.
 */
export function encryptToken(plaintext) {
  if (typeof plaintext !== "string" || !plaintext) {
    throw new SessionEncryptionError("token must be a non-empty string");
  }
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv("aes-256-gcm", getKey(), iv);
  const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return (
    PREFIX +
    iv.toString("base64url") +
    "." +
    tag.toString("base64url") +
    "." +
    ct.toString("base64url")
  );
}

/**
 * Decrypt a stored token. Values WITHOUT the enc:v1: prefix are treated as
 * legacy plaintext and returned unchanged (pending sessions are not broken).
 * Encrypted values that fail authentication or are malformed throw — the
 * error never contains token or key material.
 */
export function decryptToken(stored) {
  if (typeof stored !== "string") {
    throw new SessionEncryptionError("stored token is not a string");
  }
  if (!isEncryptedToken(stored)) {
    const versioned = stored.match(VERSIONED_RE);
    if (versioned) {
      throw new SessionEncryptionError(`unsupported ciphertext version: v${versioned[1]}`);
    }
    if (config.selfSessionEncryptionStrict) {
      // Post-migration mode: anything that is not enc:v1 ciphertext is
      // rejected — a corrupted record can never masquerade as legacy
      // plaintext and be sent to Self as a bearer token.
      throw new SessionEncryptionError("stored token is not in the encrypted format");
    }
    return stored; // legacy plaintext row (pre-encryption era)
  }
  const parts = stored.slice(PREFIX.length).split(".");
  if (parts.length !== 3) {
    throw new SessionEncryptionError("malformed encrypted token");
  }
  let iv, tag, ct;
  try {
    iv = Buffer.from(parts[0], "base64url");
    tag = Buffer.from(parts[1], "base64url");
    ct = Buffer.from(parts[2], "base64url");
  } catch {
    throw new SessionEncryptionError("malformed encrypted token");
  }
  if (iv.length !== IV_BYTES || tag.length !== 16 || ct.length === 0) {
    throw new SessionEncryptionError("malformed encrypted token");
  }
  try {
    const decipher = crypto.createDecipheriv("aes-256-gcm", getKey(), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ct), decipher.final()]).toString("utf8");
  } catch {
    throw new SessionEncryptionError("token decryption failed (wrong key or tampered data)");
  }
}
