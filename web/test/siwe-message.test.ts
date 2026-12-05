import { describe, it, expect } from "vitest";
import { SiweMessage } from "siwe";
import { buildSiweMessage } from "../src/auth/wallet";

const PARAMS = {
  domain: "localhost:4100",
  address: "0x8f79Cc00adEe3E1B557f6210e16ff61Be7b9bBFd",
  statement: "Sign in to VerifiedData",
  uri: "http://localhost:4100",
  version: "1",
  chainId: 11142220,
  nonce: "abcdef1234567890",
  issuedAt: "2025-01-01T00:00:00.000Z",
};

describe("buildSiweMessage", () => {
  it("produces the exact EIP-4361 message (snapshot)", () => {
    expect(buildSiweMessage(PARAMS)).toBe(
      [
        "localhost:4100 wants you to sign in with your Ethereum account:",
        "0x8f79Cc00adEe3E1B557f6210e16ff61Be7b9bBFd",
        "",
        "Sign in to VerifiedData",
        "",
        "URI: http://localhost:4100",
        "Version: 1",
        "Chain ID: 11142220",
        "Nonce: abcdef1234567890",
        "Issued At: 2025-01-01T00:00:00.000Z",
      ].join("\n")
    );
  });

  it("matches SiweMessage.prepareMessage() byte-for-byte (reference compat)", () => {
    const reference = new SiweMessage(PARAMS).prepareMessage();
    expect(buildSiweMessage(PARAMS)).toBe(reference);
  });

  it("matches reference output across field variations", () => {
    const cases = [
      { ...PARAMS, statement: undefined },
      { ...PARAMS, resources: ["https://example.com/tos"] },
      { ...PARAMS, expirationTime: "2030-01-01T00:00:00.000Z", notBefore: "2024-01-01T00:00:00.000Z" },
      { ...PARAMS, requestId: "req-1" },
    ];
    for (const c of cases) {
      const reference = new SiweMessage(c).prepareMessage();
      expect(buildSiweMessage(c)).toBe(reference);
    }
  });

  it("normalizes a lowercase wallet address to EIP-55", () => {
    const lower = "0x8f79cc00adee3e1b557f6210e16ff61be7b9bbfd";
    const out = buildSiweMessage({ ...PARAMS, address: lower });
    expect(out).toContain("0x8f79Cc00adEe3E1B557f6210e16ff61Be7b9bBFd");
    expect(out).not.toContain(lower);
    // And the result must be parseable by the reference implementation
    // (which rejects non-checksummed addresses outright).
    expect(() => new SiweMessage(out)).not.toThrow();
  });

  it("preserves an already-checksummed address", () => {
    const out = buildSiweMessage(PARAMS);
    expect(out).toContain(PARAMS.address);
  });

  it("rejects invalid addresses with a clear error", () => {
    expect(() => buildSiweMessage({ ...PARAMS, address: "0x1234" })).toThrow();
    expect(() => buildSiweMessage({ ...PARAMS, address: "not-an-address" })).toThrow();
  });
});
