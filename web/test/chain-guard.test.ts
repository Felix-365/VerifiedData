import { describe, it, expect, vi, afterEach } from "vitest";
import { hashTypedData, getAddress } from "viem";
import { TypedDataUtils, SignTypedDataVersion } from "@metamask/eth-sig-util";
import {
  CELO_SEPOLIA_CHAIN_ID,
  CELO_SEPOLIA_CHAIN_HEX,
  ensureCeloSepolia,
  getChainId,
  signTypedDataV4,
} from "../src/auth/wallet";

const PAYER = "0x9a44EC092Bc1Fb0B0AC9bF6E5687B1ef85Dd703c";
const ETH_SEPOLIA = 11155111; // 0xaa36a7 — the WRONG chain the old constant used
const ETH_SEPOLIA_HEX = "0xaa36a7";

function mockProvider(handlers: Record<string, unknown>) {
  const calls: { method: string; params?: unknown }[] = [];
  window.ethereum = {
    request: vi.fn(async (args: { method: string; params?: unknown }) => {
      calls.push(args);
      const v = handlers[args.method];
      if (v instanceof Error) throw v;
      if (typeof v === "function") return (v as () => unknown)();
      return v ?? null;
    }),
    on: vi.fn(),
    removeListener: vi.fn(),
  } as unknown as NonNullable<Window["ethereum"]>;
  return calls;
}

const TYPED_DATA = {
  domain: { name: "USD Coin", version: "2", chainId: CELO_SEPOLIA_CHAIN_ID, verifyingContract: "0x01C5C0122039549AD1493B8220cABEdD739BC44E" },
  types: { TransferWithAuthorization: [{ name: "from", type: "address" }] },
  primaryType: "TransferWithAuthorization",
  message: { from: PAYER },
};

afterEach(() => {
  delete window.ethereum;
  vi.unstubAllGlobals();
});

describe("chain constants", () => {
  it("CELO_SEPOLIA_CHAIN_HEX is Celo Sepolia, not Ethereum Sepolia", () => {
    // Regression: the old value 0xaa36a7 is Ethereum Sepolia (11155111).
    expect(CELO_SEPOLIA_CHAIN_ID).toBe(11142220);
    expect(CELO_SEPOLIA_CHAIN_HEX).toBe("0xaa044c");
    expect(parseInt(CELO_SEPOLIA_CHAIN_HEX, 16)).toBe(CELO_SEPOLIA_CHAIN_ID);
    expect(parseInt(CELO_SEPOLIA_CHAIN_HEX, 16)).not.toBe(ETH_SEPOLIA);
  });
});

describe("getChainId", () => {
  it("parses hex and decimal chain ids", async () => {
    mockProvider({ eth_chainId: "0xaa044c" });
    expect(await getChainId()).toBe(11142220);
    mockProvider({ eth_chainId: "11142220" });
    expect(await getChainId()).toBe(11142220);
  });

  it("returns null when the provider cannot report a chain", async () => {
    mockProvider({ eth_chainId: () => { throw new Error("no chain"); } });
    expect(await getChainId()).toBeNull();
  });
});

describe("ensureCeloSepolia", () => {
  it("awaits the switch and verifies the resulting chain", async () => {
    const calls = mockProvider({
      wallet_switchEthereumChain: null,
      eth_chainId: "0xaa044c",
    });
    await ensureCeloSepolia();
    expect(calls.some((c) => c.method === "wallet_switchEthereumChain")).toBe(true);
    expect(calls.some((c) => c.method === "eth_chainId")).toBe(true);
  });

  it("throws a clear error when the switch did not take effect", async () => {
    mockProvider({
      wallet_switchEthereumChain: null, // resolves, but chain unchanged
      eth_chainId: ETH_SEPOLIA_HEX,
    });
    await expect(ensureCeloSepolia()).rejects.toThrow(/could not switch to Celo Sepolia/);
  });

  it("adds the chain on 4902 then verifies", async () => {
    const calls = mockProvider({
      wallet_switchEthereumChain: () => { throw { code: 4902 }; },
      wallet_addEthereumChain: null,
      eth_chainId: "0xaa044c",
    });
    await ensureCeloSepolia();
    const add = calls.find((c) => c.method === "wallet_addEthereumChain");
    expect(add).toBeTruthy();
    const params = add!.params as { chainId: string }[];
    expect(params[0].chainId).toBe("0xaa044c");
  });
});

describe("signTypedDataV4 chain guard", () => {
  it("blocks signing when the active chain is Ethereum Sepolia", async () => {
    const calls = mockProvider({ eth_chainId: ETH_SEPOLIA_HEX });
    await expect(signTypedDataV4(PAYER, TYPED_DATA)).rejects.toThrow(
      /payments require Celo Sepolia \(11142220\)/
    );
    // The wallet must never see the signature request.
    expect(calls.some((c) => c.method === "eth_signTypedData_v4")).toBe(false);
  });

  it("signs when the active chain is Celo Sepolia", async () => {
    const calls = mockProvider({
      eth_chainId: "0xaa044c",
      eth_signTypedData_v4: "0x" + "ab".repeat(65),
    });
    const sig = await signTypedDataV4(PAYER, TYPED_DATA);
    expect(sig).toBe("0x" + "ab".repeat(65));
    expect(calls.some((c) => c.method === "eth_signTypedData_v4")).toBe(true);
  });

  it("blocks when the chain changes between check and sign (TOCTOU)", async () => {
    // ensureCeloSepolia reads chain #1 (correct, passes); the wallet then
    // flips to Ethereum Sepolia before signing, which reads chain #2.
    let reads = 0;
    mockProvider({
      wallet_switchEthereumChain: null,
      eth_chainId: () => (++reads === 1 ? "0xaa044c" : ETH_SEPOLIA_HEX),
    });
    await ensureCeloSepolia();
    await expect(signTypedDataV4(PAYER, TYPED_DATA)).rejects.toThrow(/Celo Sepolia/);
  });

  it("tolerates providers that cannot report a chain", async () => {
    mockProvider({ eth_chainId: null, eth_signTypedData_v4: "0x" + "cd".repeat(65) });
    const sig = await signTypedDataV4(PAYER, TYPED_DATA);
    expect(sig).toBe("0x" + "cd".repeat(65));
  });
});

// Regression for `invalid_exact_evm_payload_signature`: @x402/evm sends
// `types` WITHOUT EIP712Domain (viem tolerates it). MetaMask's eth-sig-util
// then derives a DIFFERENT domain separator, so the wallet signature fails
// facilitator verification. signTypedDataV4 must inject the EIP712Domain type.
describe("EIP-712 domain type injection", () => {
  const X402_TYPES = {
    TransferWithAuthorization: [
      { name: "from", type: "address" },
      { name: "to", type: "address" },
      { name: "value", type: "uint256" },
      { name: "validAfter", type: "uint256" },
      { name: "validBefore", type: "uint256" },
      { name: "nonce", type: "bytes32" },
    ],
  };
  const X402_TYPED_DATA = {
    domain: {
      name: "USDC",
      version: "2",
      chainId: CELO_SEPOLIA_CHAIN_ID,
      verifyingContract: "0x01C5C0122039549AD1493B8220cABEdD739BC44E",
    },
    types: X402_TYPES,
    primaryType: "TransferWithAuthorization",
    message: {
      from: getAddress(PAYER),
      to: getAddress("0x937b751f8cc5003674c17900d7fe47d41bd314fd"),
      value: 422500n,
      validAfter: 0n,
      validBefore: 1796218649n,
      nonce: "0x40cac05c79cf60cee3eebe7f15a1d04093353202403e21b96c03984b8812f5d1",
    },
  };

  async function captureSentTypedData() {
    const calls = mockProvider({
      eth_chainId: "0xaa044c",
      eth_signTypedData_v4: "0x" + "ab".repeat(65),
    });
    await signTypedDataV4(PAYER, X402_TYPED_DATA);
    const call = calls.find((c) => c.method === "eth_signTypedData_v4");
    expect(call).toBeTruthy();
    const params = call!.params as [string, string];
    return JSON.parse(params[1]);
  }

  it("adds EIP712Domain to types when the SDK omits it", async () => {
    const sent = await captureSentTypedData();
    expect(sent.types.EIP712Domain).toEqual([
      { name: "name", type: "string" },
      { name: "version", type: "string" },
      { name: "chainId", type: "uint256" },
      { name: "verifyingContract", type: "address" },
    ]);
    expect(sent.types.TransferWithAuthorization).toEqual(X402_TYPES.TransferWithAuthorization);
  });

  it("does not override an existing EIP712Domain definition", async () => {
    const custom = [{ name: "name", type: "string" }];
    const calls = mockProvider({
      eth_chainId: "0xaa044c",
      eth_signTypedData_v4: "0x" + "ab".repeat(65),
    });
    await signTypedDataV4(PAYER, {
      ...X402_TYPED_DATA,
      types: { ...X402_TYPES, EIP712Domain: custom },
    });
    const params = calls.find((c) => c.method === "eth_signTypedData_v4")!.params as [string, string];
    expect(JSON.parse(params[1]).types.EIP712Domain).toEqual(custom);
  });

  it("wallet digest (eth-sig-util) equals facilitator digest (viem)", async () => {
    const sent = await captureSentTypedData();
    // What MetaMask signs: eth-sig-util over the JSON it received.
    const walletDigest = Buffer.from(
      TypedDataUtils.eip712Hash(
        {
          domain: sent.domain,
          types: sent.types,
          primaryType: sent.primaryType,
          message: sent.message,
        },
        SignTypedDataVersion.V4
      )
    ).toString("hex");
    // What the facilitator verifies: viem hashTypedData over the payload
    // fields (decimal-string uints reconstructed as BigInt, as the
    // facilitator does with BigInt(authorization.value) etc.).
    const m = sent.message;
    const facilitatorDigest = hashTypedData({
      domain: sent.domain,
      types: sent.types,
      primaryType: sent.primaryType,
      message: {
        ...m,
        value: BigInt(m.value),
        validAfter: BigInt(m.validAfter),
        validBefore: BigInt(m.validBefore),
      },
    }).slice(2);
    expect(walletDigest).toBe(facilitatorDigest);
  });
});
