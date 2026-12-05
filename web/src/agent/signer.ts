import { keccak256, bytesToHex, hexToBytes } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import * as ed from "@noble/ed25519";

/**
 * Browser-side Self Agent request signer.
 *
 * Signing message (from @selfxyz/agent-sdk signing.js):
 *   keccak256( timestamp_ms + METHOD + canonicalUrl + keccak256(body) )
 * canonicalUrl = path + query only.
 *
 * Two supported key types:
 *  - secp256k1 (EVM linked): the 32-byte digest is signed with EIP-191
 *    personal_sign semantics via viem (matches ethers wallet.signMessage).
 *  - ed25519: the raw 32-byte digest is signed with @noble/ed25519 —
 *    identical to scripts/ed25519-agent.mjs / Ed25519Agent.signRequest.
 *
 * Private key material never leaves the browser tab and is never logged.
 */

export type AgentKeyType = "secp256k1" | "ed25519";

export interface LoadedAgentKey {
  keyType: AgentKeyType;
  /** secp256k1: account address; ed25519: derived 0x address */
  address: `0x${string}`;
  /** ed25519 only: 64-hex public key (no 0x) for x-self-agent-key */
  publicKeyHex?: string;
  /**
   * Secret material as hex, kept only so the key can be persisted to the
   * customer's own browser storage (keyStore.ts). Never sent anywhere.
   */
  secretKeyHex?: string;
  /** Sign the raw 32-byte request digest. */
  signDigest(digest: Uint8Array): Promise<`0x${string}`>;
}

/**
 * Import the customer Ed25519 key file produced by
 * scripts/register-agent-ed25519.mjs. Parsed in memory only.
 */
export async function importEd25519KeyFile(file: { text(): Promise<string> }): Promise<LoadedAgentKey> {
  const text = await file.text();
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("Key file is not valid JSON");
  }
  if (parsed.algorithm !== undefined && parsed.algorithm !== "ed25519") {
    throw new Error("Key file is not an Ed25519 VerifiedData key file");
  }
  const priv = parsed.privateKey ?? parsed.private_key ?? parsed.secretKey;
  const pub = parsed.publicKey ?? parsed.public_key ?? parsed.pubkey;
  if (typeof priv !== "string" || typeof pub !== "string") {
    throw new Error("Key file must contain privateKey and publicKey fields");
  }
  const privHex = priv.replace(/^0x/, "").toLowerCase();
  const pubHex = pub.replace(/^0x/, "").toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(privHex) || !/^[0-9a-f]{64}$/.test(pubHex)) {
    throw new Error("Key file keys must be 64 hex chars");
  }
  const privBytes = hexToBytes(`0x${privHex}`);
  const derivedPub = await ed.getPublicKeyAsync(privBytes);
  if (bytesToHex(derivedPub).slice(2) !== pubHex) {
    throw new Error("Key file public key does not match the private key");
  }
  const address = deriveAgentAddress(pubHex);
  return {
    keyType: "ed25519",
    address,
    publicKeyHex: pubHex,
    secretKeyHex: privHex,
    signDigest: async (digest) => {
      const sig = await ed.signAsync(digest, privBytes);
      return bytesToHex(sig) as `0x${string}`;
    },
  };
}

/**
 * Import an EVM agent private key (0x + 64 hex). Held in memory only.
 */
export async function importEvmAgentKey(privateKeyHex: string): Promise<LoadedAgentKey> {
  const clean = privateKeyHex.trim();
  if (!/^0x[0-9a-fA-F]{64}$/.test(clean)) {
    throw new Error("EVM agent key must be 0x + 64 hex chars");
  }
  const account = privateKeyToAccount(clean as `0x${string}`);
  return {
    keyType: "secp256k1",
    address: account.address,
    secretKeyHex: clean.replace(/^0x/, "").toLowerCase(),
    signDigest: async (digest) => {
      // EIP-191 personal_sign over the raw 32-byte digest — same bytes
      // ethers.wallet.signMessage(getBytes(digest)) produces in the SDK.
      return account.signMessage({ message: { raw: bytesToHex(digest) } });
    },
  };
}

/** Ed25519 agent address: last 20 bytes of keccak256(pubkey bytes). */
export function deriveAgentAddress(pubkeyHex: string): `0x${string}` {
  const pub = hexToBytes(`0x${pubkeyHex.replace(/^0x/, "")}`);
  const hash = keccak256(pub);
  return `0x${hash.slice(-40)}` as `0x${string}`;
}

/** Canonical path+query used in the signing message (matches SDK). */
export function canonicalizeSigningUrl(url: string): string {
  if (!url) return "";
  if (url.startsWith("http://") || url.startsWith("https://")) {
    try {
      const u = new URL(url);
      return (u.pathname || "/") + u.search;
    } catch {
      return url;
    }
  }
  if (url.startsWith("?")) return `/${url}`;
  if (url.startsWith("/")) return url;
  try {
    const u = new URL(url, "http://self.local");
    return (u.pathname || "/") + u.search;
  } catch {
    return url;
  }
}

export function computeSigningDigest(
  timestamp: string,
  method: string,
  url: string,
  body?: string
): Uint8Array {
  const canonicalUrl = canonicalizeSigningUrl(url);
  const bodyHash = keccak256(new TextEncoder().encode(body ?? ""));
  const message = timestamp + method.toUpperCase() + canonicalUrl + bodyHash;
  // keccak256 returns a 0x-hex string; the signer consumes raw bytes.
  return hexToBytes(keccak256(new TextEncoder().encode(message)));
}

/** Produce the full x-self-agent-* header set for a request. */
export async function signAgentRequest(
  key: LoadedAgentKey,
  method: string,
  url: string,
  body?: string
): Promise<Record<string, string>> {
  const timestamp = String(Date.now());
  const digest = computeSigningDigest(timestamp, method, url, body);
  const signature = await key.signDigest(digest);
  const headers: Record<string, string> = {
    "x-self-agent-address": key.address,
    "x-self-agent-signature": signature,
    "x-self-agent-timestamp": timestamp,
  };
  if (key.keyType === "ed25519") {
    headers["x-self-agent-keytype"] = "ed25519";
    headers["x-self-agent-key"] = "0x" + (key.publicKeyHex ?? "");
  }
  return headers;
}

// ── Browser-side key generation & Self challenge signing ────────────────────
// Mirrors src/ed25519.js (backend/CLI) — same wire formats, client-side only.

export const ED25519_PUBKEY_RE = /^[0-9a-fA-F]{64}$/;
export const CHALLENGE_HASH_RE = /^0x[0-9a-fA-F]{64}$/;

/**
 * Generate a fresh Ed25519 agent keypair entirely in the browser.
 * The secret key never leaves this function's caller's memory except into
 * the customer's own browser storage (keyStore.ts) — never to any server.
 */
export async function generateEd25519AgentKey(): Promise<LoadedAgentKey> {
  const { secretKey, publicKey } = await ed.keygenAsync();
  const pubHex = bytesToHex(publicKey).slice(2); // 64 hex, no 0x
  const privHex = bytesToHex(secretKey).slice(2);
  const address = deriveAgentAddress(pubHex);
  return {
    keyType: "ed25519",
    address,
    publicKeyHex: pubHex,
    secretKeyHex: privHex,
    signDigest: async (digest) => {
      const sig = await ed.signAsync(digest, secretKey);
      return bytesToHex(sig) as `0x${string}`;
    },
  };
}

/**
 * Sign a Self ed25519-challenge `challengeHash` ("0x" + 64 hex) with the
 * agent's Ed25519 secret key. Returns the 128-hex signature (no 0x) that
 * POST /agents/registration/start expects as `ed25519Signature`.
 * The signature is over the 32 RAW bytes of the hash, not the hex string.
 */
export async function signRegistrationChallenge(
  secretKeyHex: string,
  challengeHashHex: string
): Promise<string> {
  if (!CHALLENGE_HASH_RE.test(challengeHashHex)) {
    throw new Error("challengeHash must be 0x + 64 hex chars");
  }
  const secretKey = hexToBytes(`0x${secretKeyHex.replace(/^0x/, "")}`);
  const challengeBytes = hexToBytes(`0x${challengeHashHex.slice(2)}`);
  const sig = await ed.signAsync(challengeBytes, secretKey);
  return bytesToHex(sig).slice(2);
}

// ── Persistent (customer-scoped) key records ────────────────────────────────

/**
 * The serializable form of an agent key for browser storage. Contains secret
 * material — must ONLY ever be written to the customer's own IndexedDB via
 * keyStore.ts, never transmitted.
 */
export interface StoredAgentKey {
  customerId: string;
  keyType: AgentKeyType;
  address: string;
  /** ed25519: 64-hex public key (no 0x). secp256k1: absent. */
  publicKeyHex?: string;
  /** Secret key hex without 0x prefix (64 hex chars). */
  secretKeyHex: string;
  createdAt: string;
  updatedAt: string;
}

/** Convert a live LoadedAgentKey into its storable record. */
export function toStoredAgentKey(
  customerId: string,
  key: LoadedAgentKey,
  now: Date = new Date()
): StoredAgentKey {
  if (!key.secretKeyHex) {
    throw new Error("agent key has no secret material to store");
  }
  return {
    customerId,
    keyType: key.keyType,
    address: key.address,
    publicKeyHex: key.publicKeyHex,
    secretKeyHex: key.secretKeyHex,
    createdAt: now.toISOString(),
    updatedAt: now.toISOString(),
  };
}

export interface AgentKeyBackup {
  fileName: string;
  mimeType: string;
  content: string;
}

/**
 * Build a customer-initiated backup file for a key already held in memory.
 * The caller is responsible for the explicit download confirmation; this
 * function only formats secret material and never logs or transmits it.
 */
export function createAgentKeyBackup(
  key: LoadedAgentKey,
  agent: { agentId: number; agentAddress: string }
): AgentKeyBackup {
  if (!key.secretKeyHex) throw new Error("agent key has no secret material to back up");
  const agentPart = Number.isInteger(agent.agentId) ? String(agent.agentId) : "unknown";
  if (key.keyType === "secp256k1") {
    if (!/^[0-9a-f]{64}$/.test(key.secretKeyHex)) {
      throw new Error("EVM agent key backup requires 64 hex chars of secret material");
    }
    return {
      fileName: `verifieddata-agent-${agentPart}-secp256k1-key-backup.txt`,
      mimeType: "text/plain",
      content: `0x${key.secretKeyHex}\n`,
    };
  }
  if (!key.publicKeyHex || !ED25519_PUBKEY_RE.test(key.publicKeyHex)) {
    throw new Error("Ed25519 agent key backup requires a valid public key");
  }
  return {
    fileName: `verifieddata-agent-${agentPart}-ed25519-key-backup.json`,
    mimeType: "application/json",
    content:
      JSON.stringify(
        {
          format: "verifieddata-agent-key-backup",
          version: 1,
          keyType: "ed25519",
          agentId: agent.agentId,
          agentAddress: agent.agentAddress,
          publicKey: key.publicKeyHex,
          privateKey: key.secretKeyHex,
        },
        null,
        2
      ) + "\n",
  };
}

/**
 * Rebuild a LoadedAgentKey from a stored record, VERIFYING that the secret
 * material actually derives the recorded agent address. Returns null when
 * the record is malformed or the key/address don't match — callers must
 * treat that as "no usable credentials" and may delete the record.
 */
export async function agentKeyFromStored(
  stored: StoredAgentKey
): Promise<LoadedAgentKey | null> {
  try {
    if (stored.keyType === "ed25519") {
      if (!stored.publicKeyHex || !ED25519_PUBKEY_RE.test(stored.publicKeyHex)) return null;
      const secretKey = hexToBytes(`0x${stored.secretKeyHex}`);
      const derivedPub = await ed.getPublicKeyAsync(secretKey);
      if (bytesToHex(derivedPub).slice(2) !== stored.publicKeyHex.toLowerCase()) return null;
      const address = deriveAgentAddress(stored.publicKeyHex);
      if (address.toLowerCase() !== stored.address.toLowerCase()) return null;
      return {
        keyType: "ed25519",
        address: address as `0x${string}`,
        publicKeyHex: stored.publicKeyHex.toLowerCase(),
        secretKeyHex: stored.secretKeyHex,
        signDigest: async (digest) => {
          const sig = await ed.signAsync(digest, secretKey);
          return bytesToHex(sig) as `0x${string}`;
        },
      };
    }
    // secp256k1
    if (!/^0x[0-9a-fA-F]{64}$/.test(`0x${stored.secretKeyHex}`)) return null;
    const account = privateKeyToAccount(`0x${stored.secretKeyHex}` as `0x${string}`);
    if (account.address.toLowerCase() !== stored.address.toLowerCase()) return null;
    return {
      keyType: "secp256k1",
      address: account.address,
      secretKeyHex: stored.secretKeyHex,
      signDigest: async (digest) => {
        return account.signMessage({ message: { raw: bytesToHex(digest) } });
      },
    };
  } catch {
    return null;
  }
}
