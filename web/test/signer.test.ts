import { describe, it, expect } from "vitest";
import { bytesToHex, hexToBytes, verifyMessage } from "viem";
import * as ed from "@noble/ed25519";
import { computeSigningMessage } from "@selfxyz/agent-sdk/dist/signing.js";
import {
  canonicalizeSigningUrl,
  computeSigningDigest,
  createAgentKeyBackup,
  deriveAgentAddress,
  importEd25519KeyFile,
  importEvmAgentKey,
  signAgentRequest,
} from "../src/agent/signer";

const fakeFile = (json: string) => ({ text: async () => json });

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

describe("ed25519 agent key", () => {
  it("imports key file, derives address, signs verifiable digest", async () => {
    const { secretKey, publicKey } = await ed.keygenAsync();
    const pubHex = bytesToHex(publicKey).slice(2);
    const file = fakeFile(
      JSON.stringify({ algorithm: "ed25519", privateKey: bytesToHex(secretKey).slice(2), publicKey: pubHex })
    );
    const key = await importEd25519KeyFile(file);
    expect(key.keyType).toBe("ed25519");
    expect(key.publicKeyHex).toBe(pubHex);
    expect(key.address).toBe(deriveAgentAddress(pubHex));

    const headers = await signAgentRequest(key, "GET", "/v1/data/8317100");
    expect(headers["x-self-agent-keytype"]).toBe("ed25519");
    expect(headers["x-self-agent-key"]).toBe(`0x${pubHex}`);
    expect(headers["x-self-agent-address"]).toBe(key.address);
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

  it("rejects mismatched public key", async () => {
    const a = await ed.keygenAsync();
    const b = await ed.keygenAsync();
    const file = fakeFile(
      JSON.stringify({
        privateKey: bytesToHex(a.secretKey).slice(2),
        publicKey: bytesToHex(b.publicKey).slice(2),
      })
    );
    await expect(importEd25519KeyFile(file)).rejects.toThrow(/does not match/);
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

  it("creates an import-compatible Ed25519 JSON backup", async () => {
    const { secretKey, publicKey } = await ed.keygenAsync();
    const pubHex = bytesToHex(publicKey).slice(2);
    const key = await importEd25519KeyFile(
      fakeFile(
        JSON.stringify({
          privateKey: bytesToHex(secretKey).slice(2),
          publicKey: pubHex,
        })
      )
    );
    const backup = createAgentKeyBackup(key, {
      agentId: 7,
      agentAddress: key.address,
    });
    expect(backup.fileName).toBe("verifieddata-agent-7-ed25519-key-backup.json");
    const parsed = JSON.parse(backup.content);
    expect(parsed.format).toBe("verifieddata-agent-key-backup");
    expect(parsed.keyType).toBe("ed25519");
    expect(parsed.privateKey).toBe(key.secretKeyHex);
    expect(parsed.publicKey).toBe(pubHex);
  });
});
