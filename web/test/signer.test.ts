import { describe, it, expect } from "vitest";
import { bytesToHex, hexToBytes, verifyMessage } from "viem";
import * as ed from "@noble/ed25519";
import { computeSigningMessage } from "@selfxyz/agent-sdk/dist/signing.js";
import {
  agentKeyFromStored,
  canonicalizeSigningUrl,
  computeSigningDigest,
  createAgentKeyBackup,
  deriveAgentAddress,
  importEvmAgentKey,
  signAgentRequest,
  type StoredAgentKey,
} from "../src/agent/signer";

/** Build a stored-record Ed25519 key the way pre-EVM-only registrations did. */
async function storedEd25519Key(): Promise<StoredAgentKey> {
  const { secretKey, publicKey } = await ed.keygenAsync();
  const publicKeyHex = bytesToHex(publicKey).slice(2);
  return {
    customerId: "cust-1",
    keyType: "ed25519",
    address: deriveAgentAddress(publicKeyHex),
    publicKeyHex,
    secretKeyHex: bytesToHex(secretKey).slice(2),
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
}

describe("canonicalizeSigningUrl", () => {
  it("reduces absolute URLs to path+query", () => {
    expect(canonicalizeSigningUrl("https://api.example.com/v1/data/123?x=1")).toBe("/v1/data/123?x=1");
  });
  it("keeps relative paths and query-only strings", () => {
    expect(canonicalizeSigningUrl("/v1/data/5")).toBe("/v1/data/5");
    expect(canonicalizeSigningUrl("?a=1")).toBe("/?a=1");
    expect(canonicalizeSigningUrl("")).toBe("");
  });
});

describe("computeSigningDigest — SDK compatibility", () => {
  it("matches @selfxyz/agent-sdk computeSigningMessage byte-for-byte", () => {
    const ts = String(Date.now());
    const cases: [string, string, string | undefined][] = [
      ["GET", "/v1/data/8317100", undefined],
      ["GET", "https://verifieddata.example.com/v1/data/8625658?foo=bar", undefined],
      ["post", "/v1/data/1", '{"a":1}'],
      ["GET", "/v1/data/2", ""],
    ];
    for (const [method, url, body] of cases) {
      const sdkMessage = computeSigningMessage(ts, method, url, body);
      const mine = bytesToHex(computeSigningDigest(ts, method, url, body));
      expect(mine.toLowerCase()).toBe(sdkMessage.toLowerCase());
    }
  });
});

describe("ed25519 agent key (legacy stored records)", () => {
  it("loads a stored ed25519 key, derives address, signs verifiable digest", async () => {
    const stored = await storedEd25519Key();
    const key = await agentKeyFromStored(stored);
    expect(key).not.toBeNull();
    expect(key!.keyType).toBe("ed25519");
    expect(key!.publicKeyHex).toBe(stored.publicKeyHex);
    expect(key!.address).toBe(stored.address);

    const publicKey = await ed.getPublicKeyAsync(
      hexToBytes(`0x${stored.secretKeyHex}`)
    );
    const headers = await signAgentRequest(key!, "GET", "/v1/data/8317100");
    expect(headers["x-self-agent-keytype"]).toBe("ed25519");
    expect(headers["x-self-agent-key"]).toBe(`0x${stored.publicKeyHex}`);
    expect(headers["x-self-agent-address"]).toBe(key!.address);
    expect(headers["x-self-agent-signature"]).toMatch(/^0x[0-9a-f]{128}$/);
    expect(Number(headers["x-self-agent-timestamp"])).toBeGreaterThan(0);

    // Signature must verify over the exact signing digest.
    const digest = computeSigningDigest(
      headers["x-self-agent-timestamp"],
      "GET",
      "/v1/data/8317100"
    );
    const sig = hexToBytes(headers["x-self-agent-signature"] as `0x${string}`);
    const ok = await ed.verifyAsync(sig, digest, publicKey);
    expect(ok).toBe(true);
  });

  it("rejects a stored record whose address does not match the key", async () => {
    const stored = await storedEd25519Key();
    stored.address = deriveAgentAddress("00".repeat(32));
    await expect(agentKeyFromStored(stored)).resolves.toBeNull();
  });
});

describe("evm agent key", () => {
  // Hardhat/Anvil account #0 — public test key, never used with real funds.
  const TEST_KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
  const TEST_ADDR = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";

  it("derives the correct address and produces EIP-191 verifiable signatures", async () => {
    const key = await importEvmAgentKey(TEST_KEY);
    expect(key.address.toLowerCase()).toBe(TEST_ADDR.toLowerCase());
    const headers = await signAgentRequest(key, "GET", "/v1/data/1");
    expect(headers["x-self-agent-keytype"]).toBeUndefined();
    expect(headers["x-self-agent-address"].toLowerCase()).toBe(TEST_ADDR.toLowerCase());

    const digest = computeSigningDigest(
      headers["x-self-agent-timestamp"],
      "GET",
      "/v1/data/1"
    );
    // verifyMessage with {raw} performs local ecrecover of the EIP-191 sig.
    const ok = await verifyMessage({
      address: TEST_ADDR,
      message: { raw: bytesToHex(digest) },
      signature: headers["x-self-agent-signature"] as `0x${string}`,
    });
    expect(ok).toBe(true);
  });

  it("rejects malformed keys", async () => {
    await expect(importEvmAgentKey("0x1234")).rejects.toThrow();
    await expect(importEvmAgentKey("not-a-key")).rejects.toThrow();
  });
});

describe("signing digest sanity", () => {
  it("body hash changes the digest", () => {
    const a = bytesToHex(computeSigningDigest("1", "GET", "/x"));
    const b = bytesToHex(computeSigningDigest("1", "GET", "/x", "body"));
    expect(a).not.toBe(b);
    expect(hexToBytes(a).length).toBe(32);
  });
});

describe("agent key backups", () => {
  it("creates a paste-ready EVM backup containing only the private key", async () => {
    const key = await importEvmAgentKey("0x" + "33".repeat(32));
    const backup = createAgentKeyBackup(key, {
      agentId: 115,
      agentAddress: key.address,
    });
    expect(backup.fileName).toBe("verifieddata-agent-115-secp256k1-key-backup.txt");
    expect(backup.mimeType).toBe("text/plain");
    expect(backup.content).toBe(`0x${"33".repeat(32)}\n`);
    expect(backup.content).not.toContain(key.address);
  });

  it("creates an import-compatible Ed25519 JSON backup for stored keys", async () => {
    const stored = await storedEd25519Key();
    const key = await agentKeyFromStored(stored);
    expect(key).not.toBeNull();
    const backup = createAgentKeyBackup(key!, {
      agentId: 7,
      agentAddress: key!.address,
    });
    expect(backup.fileName).toBe("verifieddata-agent-7-ed25519-key-backup.json");
    const parsed = JSON.parse(backup.content);
    expect(parsed.format).toBe("verifieddata-agent-key-backup");
    expect(parsed.keyType).toBe("ed25519");
    expect(parsed.privateKey).toBe(stored.secretKeyHex);
    expect(parsed.publicKey).toBe(stored.publicKeyHex);
  });
});
