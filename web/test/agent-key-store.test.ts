import { describe, it, expect, beforeEach } from "vitest";
import "fake-indexeddb/auto";
import * as ed from "@noble/ed25519";
import { keccak256, hexToBytes } from "viem";
import {
  generateEd25519AgentKey,
  importEvmAgentKey,
  signRegistrationChallenge,
  signAgentRequest,
  computeSigningDigest,
  toStoredAgentKey,
  agentKeyFromStored,
  deriveAgentAddress,
  type StoredAgentKey,
} from "../src/agent/signer";
import {
  loadStoredAgentKey,
  saveStoredAgentKey,
  deleteStoredAgentKey,
  listStoredAgentKeyOwners,
} from "../src/agent/keyStore";

const CUST_A = "cust-a-1111";
const CUST_B = "cust-b-2222";

beforeEach(async () => {
  // Wipe the fake IndexedDB between tests.
  await new Promise<void>((resolve, reject) => {
    const req = indexedDB.deleteDatabase("verifieddata-agent-keys");
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
    req.onblocked = () => resolve();
  });
});

describe("IndexedDB agent key store", () => {
  it("saves and loads an Ed25519 agent key for a customer", async () => {
    const key = await generateEd25519AgentKey();
    await saveStoredAgentKey(CUST_A, toStoredAgentKey(CUST_A, key));
    const loaded = await loadStoredAgentKey(CUST_A);
    expect(loaded).not.toBeNull();
    expect(loaded!.keyType).toBe("ed25519");
    expect(loaded!.address.toLowerCase()).toBe(key.address.toLowerCase());
    expect(loaded!.publicKeyHex).toBe(key.publicKeyHex);
  });

  it("saves and loads an EVM (secp256k1) agent key", async () => {
    // Deterministic test key — not a real credential.
    const key = await importEvmAgentKey(
      "0x" + "11".repeat(32)
    );
    await saveStoredAgentKey(CUST_A, toStoredAgentKey(CUST_A, key));
    const loaded = await loadStoredAgentKey(CUST_A);
    expect(loaded).not.toBeNull();
    expect(loaded!.keyType).toBe("secp256k1");
    expect(loaded!.address.toLowerCase()).toBe(key.address.toLowerCase());
  });

  it("isolates keys between customers", async () => {
    const keyA = await generateEd25519AgentKey();
    const keyB = await generateEd25519AgentKey();
    await saveStoredAgentKey(CUST_A, toStoredAgentKey(CUST_A, keyA));
    await saveStoredAgentKey(CUST_B, toStoredAgentKey(CUST_B, keyB));

    const loadedA = await loadStoredAgentKey(CUST_A);
    const loadedB = await loadStoredAgentKey(CUST_B);
    expect(loadedA!.publicKeyHex).toBe(keyA.publicKeyHex);
    expect(loadedB!.publicKeyHex).toBe(keyB.publicKeyHex);
    expect(loadedA!.address).not.toBe(loadedB!.address);

    // Customer C has nothing.
    expect(await loadStoredAgentKey("cust-c-3333")).toBeNull();
    expect((await listStoredAgentKeyOwners()).sort()).toEqual([CUST_A, CUST_B].sort());
  });

  it("deletes a stored key", async () => {
    const key = await generateEd25519AgentKey();
    await saveStoredAgentKey(CUST_A, toStoredAgentKey(CUST_A, key));
    await deleteStoredAgentKey(CUST_A);
    expect(await loadStoredAgentKey(CUST_A)).toBeNull();
  });

  it("rejects a record whose secret does not match its address", async () => {
    const keyA = await generateEd25519AgentKey();
    const keyB = await generateEd25519AgentKey();
    const tampered: StoredAgentKey = {
      ...toStoredAgentKey(CUST_A, keyA),
      address: keyB.address, // address from a different key
    };
    await saveStoredAgentKey(CUST_A, tampered);
    expect(await loadStoredAgentKey(CUST_A)).toBeNull();
    // Corrupt record is cleaned up.
    expect(await listStoredAgentKeyOwners()).not.toContain(CUST_A);
  });

  it("rejects malformed secret material", async () => {
    const key = await generateEd25519AgentKey();
    const bad: StoredAgentKey = {
      ...toStoredAgentKey(CUST_A, key),
      secretKeyHex: "zz".repeat(32),
    };
    await saveStoredAgentKey(CUST_A, bad);
    expect(await loadStoredAgentKey(CUST_A)).toBeNull();
  });

  it("refuses to store a record under a different customerId", async () => {
    const key = await generateEd25519AgentKey();
    const stored = toStoredAgentKey(CUST_B, key);
    await expect(saveStoredAgentKey(CUST_A, stored)).rejects.toThrow(/customerId mismatch/);
  });
});

describe("agentKeyFromStored validation", () => {
  it("round-trips a generated Ed25519 key", async () => {
    const key = await generateEd25519AgentKey();
    const stored = toStoredAgentKey(CUST_A, key);
    const rebuilt = await agentKeyFromStored(stored);
    expect(rebuilt).not.toBeNull();
    expect(rebuilt!.address.toLowerCase()).toBe(key.address.toLowerCase());
  });

  it("returns null for a tampered ed25519 public key", async () => {
    const key = await generateEd25519AgentKey();
    const stored: StoredAgentKey = {
      ...toStoredAgentKey(CUST_A, key),
      publicKeyHex: "ab".repeat(32),
    };
    expect(await agentKeyFromStored(stored)).toBeNull();
  });

  it("round-trips an EVM key and rejects wrong addresses", async () => {
    const key = await importEvmAgentKey("0x" + "22".repeat(32));
    const rebuilt = await agentKeyFromStored(toStoredAgentKey(CUST_A, key));
    expect(rebuilt).not.toBeNull();
    const bad: StoredAgentKey = {
      ...toStoredAgentKey(CUST_A, key),
      address: "0x000000000000000000000000000000000000dEaD",
    };
    expect(await agentKeyFromStored(bad)).toBeNull();
  });
});

describe("Ed25519 registration challenge flow (browser-side)", () => {
  it("generated key -> challenge signature verifies against the public key", async () => {
    const key = await generateEd25519AgentKey();
    const challengeHash =
      "0x" + keccak256(new TextEncoder().encode("self-agent-id:test-challenge")).slice(2);
    const signature = await signRegistrationChallenge(key.secretKeyHex!, challengeHash);
    expect(signature).toMatch(/^[0-9a-f]{128}$/);
    // Verify with the raw 32 bytes, exactly as the Self API expects.
    const challengeBytes = hexToBytes(`0x${challengeHash.slice(2)}`);
    const sigBytes = hexToBytes(`0x${signature}`);
    const pubBytes = hexToBytes(`0x${key.publicKeyHex}`);
    expect(await ed.verifyAsync(sigBytes, challengeBytes, pubBytes)).toBe(true);
  });

  it("rejects malformed challenge hashes", async () => {
    const key = await generateEd25519AgentKey();
    await expect(signRegistrationChallenge(key.secretKeyHex!, "not-a-hash")).rejects.toThrow();
  });

  it("derived agent address matches the verifier convention", async () => {
    const key = await generateEd25519AgentKey();
    const hash = keccak256(hexToBytes(`0x${key.publicKeyHex}`));
    const expected = `0x${hash.slice(-40)}`;
    expect(key.address.toLowerCase()).toBe(expected.toLowerCase());
    expect(deriveAgentAddress(key.publicKeyHex!).toLowerCase()).toBe(expected.toLowerCase());
  });
});

describe("stored credentials produce valid request signatures", () => {
  it("a key loaded from IndexedDB signs requests identically to the original", async () => {
    const key = await generateEd25519AgentKey();
    await saveStoredAgentKey(CUST_A, toStoredAgentKey(CUST_A, key));
    const loaded = (await loadStoredAgentKey(CUST_A))!;

    const method = "GET";
    const url = "/v1/data/8137345";
    const timestamp = String(Date.now());
    const digest = computeSigningDigest(timestamp, method, url);

    const sigOriginal = await key.signDigest(digest);
    const sigLoaded = await loaded.signDigest(digest);
    // Ed25519 is deterministic — identical digest must give identical signature.
    expect(sigLoaded).toBe(sigOriginal);

    const headers = await signAgentRequest(loaded, method, url);
    expect(headers["x-self-agent-address"].toLowerCase()).toBe(loaded.address.toLowerCase());
    expect(headers["x-self-agent-keytype"]).toBe("ed25519");
    expect(headers["x-self-agent-key"]).toBe(`0x${loaded.publicKeyHex}`);
    expect(headers["x-self-agent-signature"]).toMatch(/^0x[0-9a-f]{128}$/);
    expect(headers["x-self-agent-timestamp"]).toBeTruthy();
  });
});
