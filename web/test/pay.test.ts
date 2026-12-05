import { describe, it, expect, vi, afterEach } from "vitest";
import { encodePaymentRequiredHeader, encodePaymentResponseHeader } from "@x402/core/http";
import { decodePaymentRequired, decodeSettlement, createPaymentSignature, describePaymentFailure } from "../src/x402/pay";
import { signTypedDataV4 } from "../src/auth/wallet";

function headersWith(name: string, value: string): Headers {
  const h = new Headers();
  h.set(name, value);
  return h;
}

describe("decodePaymentRequired", () => {
  it("decodes PAYMENT-REQUIRED header", () => {
    const required = {
      x402Version: 2,
      accepts: [
        {
          scheme: "exact",
          network: "eip155:11142220",
          amount: "211250",
          asset: "0x01C5C0122039549AD1493B8220cABEdD739BC44E",
          payTo: "0x937b751f8Cc5003674c17900d7fe47D41Bd314Fd",
        },
      ],
    };
    const headers = headersWith(
      "payment-required",
      encodePaymentRequiredHeader(required as Parameters<typeof encodePaymentRequiredHeader>[0])
    );
    const info = decodePaymentRequired(headers, null);
    expect(info?.accepts[0].amount).toBe("211250");
    expect(info?.accepts[0].network).toBe("eip155:11142220");
  });

  it("falls back to v1 body shape", () => {
    const body = {
      x402Version: 1,
      accepts: [{ scheme: "exact", network: "eip155:11142220", maxAmountRequired: "5", asset: "0xabc", payTo: "0xdef" }],
    };
    const info = decodePaymentRequired(new Headers(), body);
    expect(info?.accepts[0].scheme).toBe("exact");
  });

  it("returns null when nothing decodable", () => {
    expect(decodePaymentRequired(new Headers(), { error: "nope" })).toBeNull();
    expect(decodePaymentRequired(headersWith("payment-required", "!!!"), null)).toBeNull();
  });
});

describe("decodeSettlement", () => {
  it("decodes PAYMENT-RESPONSE settlement", () => {
    const settle = {
      success: true,
      transaction: "0x" + "ab".repeat(32),
      network: "eip155:11142220",
      payer: "0x00000000000000000000000000000000000000bb",
      amount: "211250",
    };
    const headers = headersWith(
      "payment-response",
      encodePaymentResponseHeader(settle as Parameters<typeof encodePaymentResponseHeader>[0])
    );
    const info = decodeSettlement(headers);
    expect(info?.success).toBe(true);
    expect(info?.transaction).toBe(settle.transaction);
    expect(info?.payer).toBe(settle.payer);
  });

  it("returns null without the header", () => {
    expect(decodeSettlement(new Headers())).toBeNull();
  });
});

// Regression: the x402 exact scheme puts BigInt values (uint256 fields) into
// the EIP-712 message. JSON.stringify threw "Do not know how to serialize a
// BigInt" before the wallet was ever prompted. signTypedDataV4 must serialize
// BigInt as decimal strings — the standard uint256 JSON transport.
describe("signTypedDataV4 BigInt serialization", () => {
  afterEach(() => {
    delete window.ethereum;
    vi.unstubAllGlobals();
  });

  const PAY_TO = "0x937b751f8Cc5003674c17900d7fe47D41Bd314Fd";
  const ASSET = "0x01C5C0122039549AD1493B8220cABEdD739BC44E";
  const PAYER = "0x9a44EC092Bc1Fb0B0AC9bF6E5687B1ef85Dd703c";

  function mockWallet() {
    const calls: { method: string; params: unknown[] }[] = [];
    window.ethereum = {
      request: vi.fn(async (args: { method: string; params?: unknown[] }) => {
        calls.push({ method: args.method, params: args.params ?? [] });
        if (args.method === "eth_chainId") return "0xaa044c"; // Celo Sepolia 11142220
        if (args.method === "eth_signTypedData_v4") return "0x" + "ab".repeat(65);
        return null;
      }),
    } as unknown as NonNullable<Window["ethereum"]>;
    return calls;
  }

  it("serializes BigInt uint256 fields as decimal strings", async () => {
    const calls = mockWallet();
    await signTypedDataV4(PAYER, {
      domain: { name: "USD Coin", version: "2", chainId: 11142220, verifyingContract: ASSET },
      types: { TransferWithAuthorization: [
        { name: "from", type: "address" }, { name: "to", type: "address" },
        { name: "value", type: "uint256" }, { name: "validAfter", type: "uint256" },
        { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" },
      ]},
      primaryType: "TransferWithAuthorization",
      message: {
        from: PAYER, to: PAY_TO,
        value: 211250n, validAfter: 0n, validBefore: 1765000000n,
        nonce: "0x" + "cd".repeat(32),
      },
    });
    const call = calls.find((c) => c.method === "eth_signTypedData_v4");
    expect(call).toBeTruthy();
    const typedData = JSON.parse(call!.params[1] as string);
    expect(typedData.message.value).toBe("211250");
    expect(typedData.message.validAfter).toBe("0");
    expect(typedData.message.validBefore).toBe("1765000000");
    expect(typedData.message.nonce).toBe("0x" + "cd".repeat(32));
    expect(typedData.domain.chainId).toBe(11142220);
  });

  it("createPaymentSignature produces a PAYMENT-SIGNATURE header end-to-end", async () => {
    mockWallet();
    const sig = await createPaymentSignature(PAYER, {
      x402Version: 2,
      accepts: [{
        scheme: "exact",
        network: "eip155:11142220",
        amount: "211250",
        asset: ASSET,
        payTo: PAY_TO,
        maxTimeoutSeconds: 300,
        extra: { name: "USD Coin", version: "2" },
      }],
    });
    expect(typeof sig).toBe("string");
    expect(sig.length).toBeGreaterThan(0);
    // Must be decodable base64 JSON containing the payload + signature.
    const decoded = JSON.parse(atob(sig));
    expect(decoded.payload.authorization.value).toBe("211250");
    expect(decoded.payload.authorization.to.toLowerCase()).toBe(PAY_TO.toLowerCase());
  });
});

// Regression: EIP-1193 wallet rejections are plain objects, not Error
// instances — the old `err instanceof Error ? err.message : "unknown error"`
// collapsed them and hid the real reason (this exact "unknown error" bug).
describe("describePaymentFailure", () => {
  it("surfaces a plain-object wallet rejection instead of 'unknown error'", () => {
    // Exact shape MetaMask/injected providers reject with.
    const r = describePaymentFailure(
      { code: 4001, message: "User rejected the request." },
      "wallet signature"
    );
    expect(r.rejected).toBe(true);
    expect(r.message).toContain("User rejected the request.");
    expect(r.message).toContain("4001");
    expect(r.message).not.toContain("unknown error");
    expect(r.message).toContain("nothing was signed or charged");
  });

  it("classifies Error instances and keeps the ambiguous-settlement warning", () => {
    const r = describePaymentFailure(new TypeError("fetch failed"), "payment submission");
    expect(r.rejected).toBe(false);
    expect(r.message).toContain("payment submission");
    expect(r.message).toContain("fetch failed");
    expect(r.message).toContain("do not resubmit blindly");
  });

  it("handles string throws, nested provider errors and unknown shapes", () => {
    expect(describePaymentFailure("boom", "wallet signature").message).toContain("boom");
    const nested = describePaymentFailure(
      { error: { code: -32603, message: "Internal JSON-RPC error." } },
      "wallet signature"
    );
    expect(nested.message).toContain("Internal JSON-RPC error.");
    expect(nested.message).toContain("-32603");
    expect(describePaymentFailure({}, "wallet signature").message).toContain("unknown wallet error");
    expect(describePaymentFailure(null, "wallet signature").rejected).toBe(false);
  });
});
