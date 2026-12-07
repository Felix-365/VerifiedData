import {
  createWalletClient,
  createPublicClient,
  custom,
  http,
  getAddress,
  parseEventLogs,
  type PublicClient,
  type WalletClient,
} from "viem";
import { celo } from "viem/chains";
import { toDataSuffix, withAttribution, verifyTx } from "@celo/attribution-tags";
import { ATTRIBUTION_CODES } from "./attribution";
import { CELO_NETWORKS } from "./networks";
import {
  connectWallet,
  getChainId,
  getProvider,
  describeWalletError,
} from "./auth/wallet";

/**
 * ERC-8004 identity registration for VerifiedData itself.
 *
 * The registration transaction is sent from the Loops-enrolled agent wallet
 * (browser wallet signature only — no private key ever touches this code)
 * and carries ERC-8021 attribution tags (VerifiedData repo code + Loops
 * code) via @celo/attribution-tags — see ./attribution.ts.
 * Nothing here broadcasts until registerViaBrowserWallet() is invoked by an
 * explicit user action on the Agent Identity page.
 */

// ERC-8004 registration is always on Celo mainnet regardless of the
// build-selected payment network — sourced from the shared network config.
const CELO_MAINNET = CELO_NETWORKS.mainnet;
export const CELO_MAINNET_CHAIN_ID = CELO_MAINNET.chainId;
export const CELO_MAINNET_CHAIN_HEX = CELO_MAINNET.chainHex;
export const CELO_MAINNET_RPC = CELO_MAINNET.rpc;
export const CELO_MAINNET_EXPLORER = CELO_MAINNET.explorer;

// Celo mainnet Identity Registry (docs.celo.org/build-on-celo/build-with-ai/8004)
export const ERC8004_REGISTRY = "0x8004A169FB4a3325136EB29fA0ceB6D2e539a432";

// Loops "Agents Open for Business" enrolled agent wallet — register() mints
// the NFT to msg.sender and publishes it as the agent wallet, so ONLY this
// address may send the transaction.
export const LOOPS_AGENT_WALLET = "0x937b751f8Cc5003674c17900d7fe47D41Bd314Fd";

// Public path of the ERC-8004 registration document served by the backend
// (proxied same-origin in dev, same-origin in prod).
export const AGENT_JSON_PATH = "/agent.json";

export const ERC8004_REGISTRY_ABI = [
  {
    type: "function",
    name: "register",
    stateMutability: "nonpayable",
    inputs: [{ name: "agentURI", type: "string" }],
    outputs: [{ name: "agentId", type: "uint256" }],
  },
  {
    type: "event",
    name: "Registered",
    inputs: [
      { name: "agentId", type: "uint256", indexed: true },
      { name: "agentURI", type: "string" },
      { name: "owner", type: "address", indexed: true },
    ],
  },
] as const;

export function agentUriForOrigin(origin: string): string {
  return `${origin.replace(/\/+$/, "")}${AGENT_JSON_PATH}`;
}

/** True only for the exact Loops agent wallet (any casing). */
export function isLoopsAgentWallet(address: string | null | undefined): boolean {
  if (!address) return false;
  try {
    return getAddress(address) === getAddress(LOOPS_AGENT_WALLET);
  } catch {
    return false;
  }
}

/** Switch (or add) the injected wallet to Celo MAINNET (42220). */
export async function ensureCeloMainnet(): Promise<void> {
  const provider = getProvider();
  if (!provider) return;
  try {
    await provider.request({
      method: "wallet_switchEthereumChain",
      params: [{ chainId: CELO_MAINNET_CHAIN_HEX }],
    });
  } catch (err) {
    const code = (err as { code?: number })?.code;
    if (code === 4902) {
      await provider.request({
        method: "wallet_addEthereumChain",
        params: [
          {
            chainId: CELO_MAINNET_CHAIN_HEX,
            chainName: "Celo",
            nativeCurrency: { name: "CELO", symbol: "CELO", decimals: 18 },
            rpcUrls: [CELO_MAINNET_RPC],
            blockExplorerUrls: [CELO_MAINNET_EXPLORER],
          },
        ],
      });
    } else {
      throw err;
    }
  }
  const chainId = await getChainId();
  if (chainId !== null && chainId !== CELO_MAINNET_CHAIN_ID) {
    throw new Error(
      `Wallet is on chain ${chainId}; could not switch to Celo mainnet (${CELO_MAINNET_CHAIN_ID})`
    );
  }
}

export interface PreparedRegistration {
  address: `0x${string}`;
  agentUri: string;
}

/**
 * Connect the browser wallet, move it to Celo mainnet and enforce BOTH
 * gates before any transaction can be built: correct chain (strict — a
 * provider that cannot report its chain is rejected) and the exact Loops
 * agent wallet. No transaction is sent here.
 */
export async function prepareRegistration(): Promise<PreparedRegistration> {
  const provider = getProvider();
  if (!provider) {
    throw new Error("No wallet detected — install a wallet with Celo mainnet support");
  }
  const address = (await connectWallet()) as `0x${string}`;
  await ensureCeloMainnet();

  const chainId = await getChainId();
  if (chainId !== CELO_MAINNET_CHAIN_ID) {
    throw new Error(
      `Wallet chain could not be verified as Celo mainnet (${CELO_MAINNET_CHAIN_ID}); refusing to continue`
    );
  }
  if (!isLoopsAgentWallet(address)) {
    throw new Error(
      `This registration must be sent from the Loops agent wallet ${LOOPS_AGENT_WALLET}. Connected wallet: ${address}.`
    );
  }
  return { address, agentUri: agentUriForOrigin(window.location.origin) };
}

export interface RegistrationResult {
  txHash: `0x${string}`;
  agentId: number;
  blockNumber: bigint;
  agentUri: string;
  /** Attribution codes recovered from the mined transaction (read-only check). */
  attributionCodes: string[] | null;
}

/**
 * Parse the agentId from a mined transaction receipt's Registered event.
 * Returns null when the event is absent (e.g. reverted or unrelated tx).
 */
export function parseRegisteredAgentId(
  receipt: { logs: readonly unknown[] } | null | undefined
): bigint | null {
  if (!receipt?.logs?.length) return null;
  try {
    const parsed = parseEventLogs({
      abi: ERC8004_REGISTRY_ABI,
      // parseEventLogs accepts the receipt's raw log shape; cast keeps the
      // helper tolerant of partial mocks in tests.
      logs: receipt.logs as never,
    });
    const ev = parsed.find((e) => e.eventName === "Registered");
    return ev ? (ev.args as { agentId: bigint }).agentId : null;
  } catch {
    return null;
  }
}

export interface SubmitOptions {
  walletClient: WalletClient;
  publicClient: PublicClient;
  account: `0x${string}`;
  agentUri: string;
  attributionTag?: string | readonly string[];
  /** Optional gas/fee overrides forwarded to writeContract (tests, wallets
   *  that cannot estimate). Omit in the browser path — the wallet estimates. */
  txOverrides?: Record<string, unknown>;
}

/**
 * Broadcast register(agentURI) through an already-attributed wallet client
 * and return the mined agentId. This is the ONLY function that sends a
 * transaction — callers must invoke it from an explicit user gesture.
 */
export async function submitRegistration(opts: SubmitOptions): Promise<{
  txHash: `0x${string}`;
  agentId: number;
  blockNumber: bigint;
}> {
  const tag = opts.attributionTag ?? ATTRIBUTION_CODES;
  const taggedClient = opts.walletClient.extend(withAttribution(tag));

  const txHash = await taggedClient.writeContract({
    address: ERC8004_REGISTRY,
    abi: ERC8004_REGISTRY_ABI,
    functionName: "register",
    args: [opts.agentUri],
    account: opts.account,
    chain: celo,
    ...(opts.txOverrides ?? {}),
  } as Parameters<typeof taggedClient.writeContract>[0]);

  const receipt = await opts.publicClient.waitForTransactionReceipt({ hash: txHash });
  if (receipt.status !== "success") {
    throw new Error(`Registration transaction reverted (${txHash})`);
  }
  const agentId = parseRegisteredAgentId(receipt);
  if (agentId == null) {
    throw new Error(
      `Transaction ${txHash} succeeded but no Registered event was found — do not retry blindly`
    );
  }
  return { txHash, agentId: Number(agentId), blockNumber: receipt.blockNumber };
}

/**
 * Full browser-wallet flow: prepare (connect + chain + wallet gates), build
 * the attributed clients and submit. Returns the mined agentId plus a
 * read-only verifyTx attribution check.
 */
export async function registerViaBrowserWallet(): Promise<RegistrationResult> {
  const { address, agentUri } = await prepareRegistration();
  const provider = getProvider();
  if (!provider) throw new Error("Wallet disconnected");

  const walletClient = createWalletClient({
    account: address,
    chain: celo,
    transport: custom(provider as unknown as Parameters<typeof custom>[0]),
  });
  const publicClient = createPublicClient({
    chain: celo,
    transport: http(CELO_MAINNET_RPC),
  });

  const { txHash, agentId, blockNumber } = await submitRegistration({
    walletClient: walletClient as unknown as WalletClient,
    publicClient: publicClient as unknown as PublicClient,
    account: address,
    agentUri,
  });

  let attributionCodes: string[] | null = null;
  try {
    const v = await verifyTx({ client: publicClient, hash: txHash });
    attributionCodes = v?.codes ?? null;
  } catch {
    // Verification is best-effort reporting only — the tx is already mined.
  }

  return { txHash, agentId, blockNumber, agentUri, attributionCodes };
}

// ERC-8021 tag Loops issued for this hackathon entry — used ONLY by the
// temporary one-time attribution probe below, never by product flows.
export const HACKATHON_ATTRIBUTION_TAG = "celo_788d5bdd9094";

export interface AttributionProbeResult {
  txHash: `0x${string}`;
  blockNumber: bigint;
}

/**
 * TEMPORARY (Loops hackathon): send ONE zero-value Celo mainnet transfer
 * from the Loops agent wallet to a user-supplied recipient, carrying only
 * the ERC-8021 attribution suffix in `data`. Same wallet gates as
 * prepareRegistration(); never automatic — the wallet prompts the user.
 */
export async function sendAttributionProbe(
  recipient: string
): Promise<AttributionProbeResult> {
  const provider = getProvider();
  if (!provider) {
    throw new Error("No wallet detected — install a wallet with Celo mainnet support");
  }
  const address = (await connectWallet()) as `0x${string}`;
  if (!isLoopsAgentWallet(address)) {
    throw new Error(
      `This transaction must be sent from the Loops agent wallet ${LOOPS_AGENT_WALLET}. Connected wallet: ${address}.`
    );
  }
  const to = getAddress(recipient); // validates + EIP-55 checksums; throws on bad input
  if (to.toLowerCase() === address.toLowerCase()) {
    throw new Error("Recipient must be a different wallet address than the sender");
  }
  // MetaMask rejects ANY transaction carrying data to an account it manages
  // ("External transactions to internal accounts cannot include data" —
  // MetaMask treats its own accounts, not just the sender, as internal).
  // Catch that case here with a clear message instead of an opaque wallet
  // error. eth_accounts returns every account this provider exposes.
  try {
    const managed = (await provider.request({ method: "eth_accounts" })) as string[];
    if (managed?.some((a) => typeof a === "string" && a.toLowerCase() === to.toLowerCase())) {
      throw new Error(
        "Recipient is an account managed by this wallet — MetaMask blocks data-carrying transactions to its own accounts. Use an external address (e.g. a fresh wallet or 0x000000000000000000000000000000000000dEaD)."
      );
    }
  } catch (err) {
    if (err instanceof Error && err.message.includes("MetaMask blocks")) throw err;
    // eth_accounts unsupported/failed — proceed; the wallet will still gate.
  }
  await ensureCeloMainnet();

  const walletClient = createWalletClient({
    account: address,
    chain: celo,
    transport: custom(provider as unknown as Parameters<typeof custom>[0]),
  });
  const publicClient = createPublicClient({
    chain: celo,
    transport: http(CELO_MAINNET_RPC),
  });

  const txHash = await walletClient.sendTransaction({
    to,
    value: 0n,
    data: toDataSuffix(HACKATHON_ATTRIBUTION_TAG),
    account: address,
    chain: celo,
  } as Parameters<typeof walletClient.sendTransaction>[0]);

  const receipt = await publicClient.waitForTransactionReceipt({ hash: txHash });
  if (receipt.status !== "success") {
    throw new Error(`Transaction reverted (${txHash})`);
  }
  return { txHash, blockNumber: receipt.blockNumber };
}

export { describeWalletError };
