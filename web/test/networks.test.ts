import { describe, it, expect, vi, afterEach } from "vitest";
import {
  CELO_NETWORKS,
  networkByX402,
  networkLabel,
  explorerTxUrl,
} from "../src/networks";
import { ensureCeloChain, signTypedDataV4 } from "../src/auth/wallet";

const PAYER = "0x9a44EC092Bc1Fb0B0AC9bF6E5687B1ef85Dd703c";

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

afterEach(() => {
  delete window.ethereum;
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe("CELO_NETWORKS", () => {
  it("defines Celo Sepolia testnet constants", () => {
    const n = CELO_NETWORKS.testnet;
    expect(n.chainId).toBe(11142220);
    expect(n.chainHex).toBe("0xaa044c");
    expect(n.rpc).toBe("https://forno.celo-sepolia.celo-testnet.org");
    expect(n.explorer).toBe("https://sepolia.celoscan.io");
    expect(n.usdc).toBe("0x01C5C0122039549AD1493B8220cABEdD739BC44E");
    expect(n.x402Network).toBe("eip155:11142220");
  });

  it("defines Celo mainnet constants", () => {
    const n = CELO_NETWORKS.mainnet;
    expect(n.chainId).toBe(42220);
    expect(n.chainHex).toBe("0xa4ec");
    expect(n.rpc).toBe("https://forno.celo.org");
    expect(n.explorer).toBe("https://celoscan.io");
    expect(n.usdc).toBe("0xcebA9300f2b948710d2653dD7B07f33A8B32118C");
    expect(n.x402Network).toBe("eip155:42220");
  });

  it("defaults the active network to testnet when VITE_CELO_NETWORK is unset", async () => {
    vi.stubEnv("VITE_CELO_NETWORK", "");
    vi.resetModules();
    const m = await import("../src/networks");
    expect(m.ACTIVE_CELO_NETWORK.key).toBe("testnet");
    expect(m.ACTIVE_CELO_NETWORK.chainId).toBe(11142220);
  });

  it("selects mainnet when VITE_CELO_NETWORK=mainnet", async () => {
    vi.stubEnv("VITE_CELO_NETWORK", "mainnet");
    vi.resetModules();
    const m = await import("../src/networks");
    expect(m.ACTIVE_CELO_NETWORK.chainId).toBe(42220);
    expect(m.ACTIVE_CELO_NETWORK.chainHex).toBe("0xa4ec");
    expect(m.ACTIVE_CELO_NETWORK.rpc).toBe("https://forno.celo.org");
    expect(m.ACTIVE_CELO_NETWORK.explorer).toBe("https://celoscan.io");
  });

  it("falls back to testnet on an unknown VITE_CELO_NETWORK", async () => {
    vi.stubEnv("VITE_CELO_NETWORK", "bogus");
    vi.resetModules();
    const m = await import("../src/networks");
    expect(m.ACTIVE_CELO_NETWORK.key).toBe("testnet");
  });
});

describe("network lookup helpers", () => {
  it("networkByX402 resolves both supported networks", () => {
    expect(networkByX402("eip155:11142220")?.label).toBe("Celo Sepolia");
    expect(networkByX402("eip155:42220")?.label).toBe("Celo mainnet");
    expect(networkByX402("eip155:1")).toBeUndefined();
    expect(networkByX402(null)).toBeUndefined();
  });

  it("networkLabel falls back to the raw id for unknown networks", () => {
    expect(networkLabel("eip155:42220")).toBe("Celo mainnet");
    expect(networkLabel("eip155:999")).toBe("eip155:999");
    expect(networkLabel(null)).toBe("unknown network");
  });

  it("explorerTxUrl builds per-network explorer links", () => {
    expect(explorerTxUrl("eip155:11142220", "0xabc")).toBe(
      "https://sepolia.celoscan.io/tx/0xabc"
    );
    expect(explorerTxUrl("eip155:42220", "0xabc")).toBe(
      "https://celoscan.io/tx/0xabc"
    );
    expect(explorerTxUrl("eip155:999", "0xabc")).toBeNull();
  });
});

describe("ensureCeloChain (mainnet)", () => {
  it("switches the wallet to Celo mainnet and verifies", async () => {
    const calls = mockProvider({
      wallet_switchEthereumChain: null,
      eth_chainId: "0xa4ec",
    });
    await ensureCeloChain(CELO_NETWORKS.mainnet);
    const sw = calls.find((c) => c.method === "wallet_switchEthereumChain");
    expect((sw!.params as { chainId: string }[])[0].chainId).toBe("0xa4ec");
    expect(calls.some((c) => c.method === "eth_chainId")).toBe(true);
  });

  it("adds Celo mainnet on 4902 with correct chain params", async () => {
    const calls = mockProvider({
      wallet_switchEthereumChain: () => {
        throw { code: 4902 };
      },
      wallet_addEthereumChain: null,
      eth_chainId: "0xa4ec",
    });
    await ensureCeloChain(CELO_NETWORKS.mainnet);
    const add = calls.find((c) => c.method === "wallet_addEthereumChain");
    const params = add!.params as {
      chainId: string;
      chainName: string;
      rpcUrls: string[];
      blockExplorerUrls: string[];
    }[];
    expect(params[0].chainId).toBe("0xa4ec");
    expect(params[0].chainName).toBe("Celo mainnet");
    expect(params[0].rpcUrls).toEqual(["https://forno.celo.org"]);
    expect(params[0].blockExplorerUrls).toEqual(["https://celoscan.io"]);
  });

  it("rejects when the wallet stays on the wrong chain", async () => {
    mockProvider({
      wallet_switchEthereumChain: null,
      eth_chainId: "0xaa044c", // still Sepolia
    });
    await expect(ensureCeloChain(CELO_NETWORKS.mainnet)).rejects.toThrow(
      /could not switch to Celo mainnet \(42220\)/
    );
  });
});

describe("signTypedDataV4 network guard", () => {
  const MAINNET_TYPED_DATA = {
    domain: {
      name: "USD Coin",
      version: "2",
      chainId: 42220,
      verifyingContract: "0xcebA9300f2b948710d2653dD7B07f33A8B32118C",
    },
    types: { TransferWithAuthorization: [{ name: "from", type: "address" }] },
    primaryType: "TransferWithAuthorization",
    message: { from: PAYER },
  };

  it("rejects signing a mainnet payload while wallet is on Sepolia", async () => {
    const calls = mockProvider({ eth_chainId: "0xaa044c" });
    await expect(signTypedDataV4(PAYER, MAINNET_TYPED_DATA)).rejects.toThrow(
      /payments require Celo mainnet \(42220\)/
    );
    expect(calls.some((c) => c.method === "eth_signTypedData_v4")).toBe(false);
  });

  it("signs a mainnet payload when wallet is on Celo mainnet", async () => {
    const calls = mockProvider({
      eth_chainId: "0xa4ec",
      eth_signTypedData_v4: "0x" + "ef".repeat(65),
    });
    const sig = await signTypedDataV4(PAYER, MAINNET_TYPED_DATA);
    expect(sig).toBe("0x" + "ef".repeat(65));
    expect(calls.some((c) => c.method === "eth_signTypedData_v4")).toBe(true);
  });

  it("still guards Sepolia payloads against a mainnet wallet", async () => {
    const sepoliaPayload = {
      ...MAINNET_TYPED_DATA,
      domain: { ...MAINNET_TYPED_DATA.domain, chainId: 11142220 },
    };
    mockProvider({ eth_chainId: "0xa4ec" });
    await expect(signTypedDataV4(PAYER, sepoliaPayload)).rejects.toThrow(
      /payments require Celo Sepolia \(11142220\)/
    );
  });
});
