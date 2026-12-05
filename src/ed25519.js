import * as ed from "@noble/ed25519";
import { keccak_256 } from "@noble/hashes/sha3";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils";

/**
 * Ed25519 agent key helpers for customer-controlled Self Agent registration.
 *
 * Used by the customer-side CLI (scripts/register-agent-ed25519.mjs) and by
 * tests. The backend NEVER imports the secret-key paths for storage; only
 * public-key derivation and challenge signing live here.
 *
 * Conventions (Self Agent ID REST API):
 *   - public key:  64 hex chars, no 0x prefix
 *   - signature:   128 hex chars, no 0x prefix — Ed25519 over the 32 RAW bytes
 *                  of challengeHash (hex-decoded, NOT the hex string)
 *   - agentAddress: last 20 bytes of keccak256(pubkey), 0x-prefixed —
 *                  matches Ed25519Verifier.deriveAddress on-chain and the
 *                  verifier's signerAddress derivation.
 */

export const PUBKEY_RE = /^[0-9a-fA-F]{64}$/;
export const SIGNATURE_RE = /^[0-9a-fA-F]{128}$/;
export const CHALLENGE_HASH_RE = /^0x[0-9a-fA-F]{64}$/;

/** Generate a fresh Ed25519 keypair. Returns Uint8Arrays (32 bytes each). */
export async function generateKeyPair() {
  const { secretKey, publicKey } = await ed.keygenAsync();
  return { secretKey, publicKey };
}

export function publicKeyHex(publicKey) {
  return bytesToHex(publicKey);
}

export function secretKeyHex(secretKey) {
  return bytesToHex(secretKey);
}

export function publicKeyFromHex(hex) {
  return hexToBytes(hex);
}

export function secretKeyFromHex(hex) {
  return hexToBytes(hex);
}

/**
 * Sign the 32 raw bytes of a Self ed25519-challenge `challengeHash`.
 * @param {Uint8Array} secretKey 32-byte Ed25519 secret key
 * @param {string} challengeHashHex "0x" + 64 hex chars
 * @returns {string} 128 hex chars, no 0x
 */
export async function signChallengeHash(secretKey, challengeHashHex) {
  if (!CHALLENGE_HASH_RE.test(challengeHashHex)) {
    throw new Error("challengeHash must be 0x + 64 hex chars");
  }
  const challengeBytes = hexToBytes(challengeHashHex.slice(2));
  const sig = await ed.signAsync(challengeBytes, secretKey);
  return bytesToHex(sig);
}

/**
 * Derive the agent's Ethereum-style address from its public key:
 * last 20 bytes of keccak256(pubkey). Lowercase 0x form.
 */
export function deriveAgentAddress(publicKey) {
  const pub = publicKey instanceof Uint8Array ? publicKey : publicKeyFromHex(publicKey);
  const hash = keccak_256(pub);
  return "0x" + bytesToHex(hash.slice(-20));
}

/** Verify a challenge signature (used by tests / self-checks). */
export async function verifyChallengeSignature(publicKey, challengeHashHex, signatureHex) {
  const challengeBytes = hexToBytes(challengeHashHex.slice(2));
  const sig = hexToBytes(signatureHex);
  const pub = publicKey instanceof Uint8Array ? publicKey : publicKeyFromHex(publicKey);
  return ed.verifyAsync(sig, challengeBytes, pub);
}
