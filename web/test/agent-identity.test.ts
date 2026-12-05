import { describe, it, expect, vi, afterEach } from "vitest";
import {
  createWalletClient,
  createPublicClient,
  custom,
  encodeEventTopics,
  encodeAbiParameters,
  decodeFunctionData,
  getAddress,
  type Hex,
  type WalletClient,
  type PublicClient,
} from "viem";
import { celo } from "viem/chains";
import { toDataSuffix } from "@celo/attribution-tags";
import {
  ATTRIBUTION_CODES,
  VERIFIEDDATA_ATTRIBUTION_CODE,
} from "../src/attribution";
import {
  CELO_MAINNET_CHAIN_ID,
  CELO_MAINNET_CHAIN_HEX,
  ERC8004_REGISTRY,
  ERC8004_REGISTRY_ABI,
  LOOPS_AGENT_WALLET,
  agentUriForOrigin,
  isLoopsAgentWallet,
  ensureCeloMainnet,
  prepareRegistration,
  parseRegisteredAgentId,
  submitRegistration,
} from "../src/agentIdentity";

const WRONG_WALLET = "0x9a44EC092Bc1Fb0B0AC9bF6E5687B1ef85Dd703c";
const AGENT_URI = "https://verifieddata.example.com/agent.json";
const MINED_AGENT_ID = 12345n;
const TX_HASH = `0x${"ab".repeat(32)}` as Hex;

// ── window.ethereum mock (same pattern as chain-guard.test.ts) ──────────────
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

// ── EIP-1193 mock for viem custom() transports ──────────────────────────────
function rpcMock(handlers: Record<string, unknown>) {
  const calls: { method: string; params?: unknown }[] = [];
  const provider = {
    request: async ({ method, params }: { method: string; params?: unknown }) => {
      calls.push({ method, params });
      const v = handlers[method];
      if (v instanceof Error) throw v;
      if (typeof v === "function") return (v as (p?: unknown) => unknown)(params);
      if (v === undefined) throw new Error(`unmocked rpc method: ${method}`);
      return v;
    },
  };
  return { provider: provider as never, calls };
}

function registeredLog(agentUri: string, agentId = MINED_AGENT_ID) {
  return {
    address: ERC8004_REGISTRY,
    blockHash: `0x${"00".repeat(32)}`,
    blockNumber: "0x10",
    data: encodeAbiParameters([{ type: "string" }], [agentUri]),
    logIndex: "0x0",
    removed: false,
    topics: encodeEventTopics({
      abi: ERC8004_REGISTRY_ABI,
      eventName: "Registered",
      args: { agentId, owner: LOOPS_AGENT_WALLET },
    }),
    transactionHash: TX_HASH,
    transactionIndex: "0x0",
  };
}

function minedReceipt(agentUri: string) {
  return {
    blockHash: `0x${"00".repeat(32)}`,
    blockNumber: "0x10",
    contractAddress: null,
    cumulativeGasUsed: "0x0",
    effectiveGasPrice: "0x0",
    from: LOOPS_AGENT_WALLET,
    gasUsed: "0x0",
    logs: [registeredLog(agentUri)],
    logsBloom: `0x${"00".repeat(256)}`,
    status: "0x1",
    to: ERC8004_REGISTRY,
    transactionHash: TX_HASH,
    transactionIndex: "0x0",
    type: "0x2",
  };
}

const FEE_OVERRIDES = {
  gas: 500_000n,
  maxFeePerGas: 50_000_000_000n,
  maxPriorityFeePerGas: 1_000_000_000n,
};

afterEach(() => {
  delete window.ethereum;
  vi.unstubAllGlobals();
});

describe("constants", () => {
  it("pins Celo mainnet, the Identity Registry and the agent wallet", () => {
    expect(CELO_MAINNET_CHAIN_ID).toBe(42220);
    expect(parseInt(CELO_MAINNET_CHAIN_HEX, 16)).toBe(42220);
    expect(ERC8004_REGISTRY).toBe("0x8004A169FB4a3325136EB29fA0ceB6D2e539a432");
    expect(LOOPS_AGENT_WALLET).toBe("0x937b751f8Cc5003674c17900d7fe47D41Bd314Fd");
    // VerifiedData's own repo-derived ERC-8021 code.
    expect(toDataSuffix(VERIFIEDDATA_ATTRIBUTION_CODE)).toBe(
      "0x63656c6f5f336130393630633131303766110080218021802180218021802180218021"
    );
  });
});

describe("agentUriForOrigin / isLoopsAgentWallet", () => {
  it("builds the agentURI from the serving origin", () => {
    expect(agentUriForOrigin("https://app.example.com/")).toBe("https://app.example.com/agent.json");
    expect(agentUriForOrigin("https://app.example.com")).toBe("https://app.example.com/agent.json");
  });

  it("accepts the Loops wallet in any casing, rejects everything else", () => {
    expect(isLoopsAgentWallet(LOOPS_AGENT_WALLET)).toBe(true);
    expect(isLoopsAgentWallet(LOOPS_AGENT_WALLET.toLowerCase())).toBe(true);
    expect(isLoopsAgentWallet(WRONG_WALLET)).toBe(false);
    expect(isLoopsAgentWallet(null)).toBe(false);
    expect(isLoopsAgentWallet("not-an-address")).toBe(false);
  });
});

describe("ensureCeloMainnet", () => {
  it("switches and verifies chain 42220", async () => {
    const calls = mockProvider({
      wallet_switchEthereumChain: null,
      eth_chainId: "0xa4ec",
    });
    await ensureCeloMainnet();
    expect(calls.some((c) => c.method === "wallet_switchEthereumChain")).toBe(true);
    const sw = calls.find((c) => c.method === "wallet_switchEthereumChain");
    expect((sw!.params as { chainId: string }[])[0].chainId).toBe("0xa4ec");
  });

  it("adds Celo mainnet on 4902", async () => {
    const calls = mockProvider({
      wallet_switchEthereumChain: () => {
        throw { code: 4902 };
      },
      wallet_addEthereumChain: null,
      eth_chainId: "0xa4ec",
    });
    await ensureCeloMainnet();
    const add = calls.find((c) => c.method === "wallet_addEthereumChain");
    expect((add!.params as { chainId: string }[])[0].chainId).toBe("0xa4ec");
  });

  it("throws when the wallet stays on another chain", async () => {
    mockProvider({
      wallet_switchEthereumChain: null,
      eth_chainId: "0xaa044c", // Celo Sepolia — wrong for mainnet registration
    });
    await expect(ensureCeloMainnet()).rejects.toThrow(/could not switch to Celo mainnet/);
  });
});

describe("prepareRegistration gates", () => {
  it("rejects a wrong wallet before anything can be sent", async () => {
    const calls = mockProvider({
      eth_requestAccounts: [WRONG_WALLET],
      wallet_switchEthereumChain: null,
      eth_chainId: "0xa4ec",
    });
    await expect(prepareRegistration()).rejects.toThrow(/Loops agent wallet/);
    expect(calls.some((c) => c.method === "eth_sendTransaction")).toBe(false);
    expect(calls.some((c) => c.method === "eth_signTransaction")).toBe(false);
  });

  it("rejects when the chain cannot be proven to be mainnet", async () => {
    mockProvider({
      eth_requestAccounts: [LOOPS_AGENT_WALLET],
      wallet_switchEthereumChain: null,
      eth_chainId: () => {
        throw new Error("no chain");
      },
    });
    await expect(prepareRegistration()).rejects.toThrow(/could not be verified as Celo mainnet/);
  });

  it("returns the wallet and agentURI for the correct wallet on mainnet", async () => {
    mockProvider({
      eth_requestAccounts: [LOOPS_AGENT_WALLET.toLowerCase()],
      wallet_switchEthereumChain: null,
      eth_chainId: "0xa4ec",
    });
    const prepared = await prepareRegistration();
    expect(getAddress(prepared.address)).toBe(getAddress(LOOPS_AGENT_WALLET));
    expect(prepared.agentUri).toMatch(/\/agent\.json$/);
  });
});

describe("parseRegisteredAgentId", () => {
  it("extracts the agentId from the Registered event", () => {
    expect(parseRegisteredAgentId({ logs: [registeredLog(AGENT_URI)] })).toBe(MINED_AGENT_ID);
  });

  it("returns null for empty or unrelated logs", () => {
    expect(parseRegisteredAgentId({ logs: [] })).toBeNull();
    expect(parseRegisteredAgentId(null)).toBeNull();
    expect(
      parseRegisteredAgentId({
        logs: [{ address: ERC8004_REGISTRY, topics: [`0x${"11".repeat(32)}`], data: "0x", blockNumber: "0x1", transactionHash: TX_HASH, transactionIndex: "0x0", logIndex: "0x0", removed: false }],
      })
    ).toBeNull();
  });
});

describe("submitRegistration (attributed writeContract)", () => {
  function clientsFor(receipt: unknown) {
    const rpc = rpcMock({
      eth_chainId: "0xa4ec",
      eth_getTransactionCount: "0x0",
      eth_blockNumber: "0x20",
      eth_sendTransaction: TX_HASH,
      eth_getTransactionReceipt: receipt,
      // Fee overrides in txOverrides skip estimateGas/feeHistory entirely.
    });
    const walletClient = createWalletClient({
      account: LOOPS_AGENT_WALLET as `0x${string}`,
      chain: celo,
      transport: custom(rpc.provider),
    });
    const publicClient = createPublicClient({
      chain: celo,
      transport: custom(rpc.provider),
    });
    return {
      rpc,
      walletClient: walletClient as unknown as WalletClient,
      publicClient: publicClient as unknown as PublicClient,
    };
  }

  it("sends register(agentURI) with the full attribution suffix and parses the agentId", async () => {
    const { rpc, walletClient, publicClient } = clientsFor(minedReceipt(AGENT_URI));
    const result = await submitRegistration({
      walletClient,
      publicClient,
      account: LOOPS_AGENT_WALLET as `0x${string}`,
      agentUri: AGENT_URI,
      txOverrides: FEE_OVERRIDES,
    });

    expect(result.txHash).toBe(TX_HASH);
    expect(result.agentId).toBe(Number(MINED_AGENT_ID));

    const sent = rpc.calls.find((c) => c.method === "eth_sendTransaction");
    expect(sent).toBeTruthy();
    const tx = (sent!.params as [{ to: string; data: Hex; from: string }])[0];
    expect(getAddress(tx.to)).toBe(getAddress(ERC8004_REGISTRY));
    expect(getAddress(tx.from)).toBe(getAddress(LOOPS_AGENT_WALLET));

    // Attribution: calldata must end with the official ERC-8021 suffix
    // carrying VerifiedData's own repo-derived code — and nothing else.
    const suffix = toDataSuffix(ATTRIBUTION_CODES).slice(2).toLowerCase();
    expect(tx.data.toLowerCase().endsWith(suffix)).toBe(true);
    const hex = (s: string) => Buffer.from(s, "utf8").toString("hex");
    expect(suffix).toContain(hex(VERIFIEDDATA_ATTRIBUTION_CODE));
    expect(suffix).not.toContain(hex("celo_788d5bdd9094"));

    // The register(string) argument survives intact before the suffix.
    const body = `0x${tx.data.slice(2, -suffix.length)}` as Hex;
    const decoded = decodeFunctionData({ abi: ERC8004_REGISTRY_ABI, data: body });
    expect(decoded.functionName).toBe("register");
    expect(decoded.args[0]).toBe(AGENT_URI);
  });

  it("honours an explicit attributionTag override (single or multi-code)", async () => {
    const { rpc, walletClient, publicClient } = clientsFor(minedReceipt(AGENT_URI));
    await submitRegistration({
      walletClient,
      publicClient,
      account: LOOPS_AGENT_WALLET as `0x${string}`,
      agentUri: AGENT_URI,
      attributionTag: ["celo_aaa111", "celo_bbb222"],
      txOverrides: FEE_OVERRIDES,
    });
    const sent = rpc.calls.find((c) => c.method === "eth_sendTransaction");
    const tx = (sent!.params as [{ data: Hex }])[0];
    const suffix = toDataSuffix(["celo_aaa111", "celo_bbb222"]).slice(2).toLowerCase();
    expect(tx.data.toLowerCase().endsWith(suffix)).toBe(true);
    const vdHex = Buffer.from(VERIFIEDDATA_ATTRIBUTION_CODE, "utf8").toString("hex");
    expect(tx.data.toLowerCase()).not.toContain(vdHex);
  });

  it("throws when the receipt carries no Registered event", async () => {
    const receipt = { ...minedReceipt(AGENT_URI), logs: [] };
    const { walletClient, publicClient } = clientsFor(receipt);
    await expect(
      submitRegistration({
        walletClient,
        publicClient,
        account: LOOPS_AGENT_WALLET as `0x${string}`,
        agentUri: AGENT_URI,
        txOverrides: FEE_OVERRIDES,
      })
    ).rejects.toThrow(/no Registered event/);
  });

  it("throws when the transaction reverted", async () => {
    const receipt = { ...minedReceipt(AGENT_URI), status: "0x0" };
    const { walletClient, publicClient } = clientsFor(receipt);
    await expect(
      submitRegistration({
        walletClient,
        publicClient,
        account: LOOPS_AGENT_WALLET as `0x${string}`,
        agentUri: AGENT_URI,
        txOverrides: FEE_OVERRIDES,
      })
    ).rejects.toThrow(/reverted/);
  });
});
