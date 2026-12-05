import { getAddress } from "viem";
import { endpoints } from "../api/client";
import { ACTIVE_CELO_NETWORK, CELO_NETWORKS, type CeloNetwork } from "../networks";

/**
 * SIWE wallet sign-in. The session lives in the backend's HttpOnly cookie —
 * nothing token-shaped is stored in the browser.
 *
 * The SIWE domain/uri must match the backend's SIWE_DOMAIN/SIWE_URI config
 * (the backend rejects mismatches). They are NOT necessarily the page origin.
 */

export interface Eip1193Provider {
  request(args: { method: string; params?: unknown[] | object }): Promise<unknown>;
  on?(event: string, listener: (...args: unknown[]) => void): void;
  removeListener?(event: string, listener: (...args: unknown[]) => void): void;
}

declare global {
  interface Window {
    ethereum?: Eip1193Provider;
  }
}

// Sepolia constants kept for callers/tests that reference them explicitly;
// the ACTIVE network (testnet|mainnet) is selected via VITE_CELO_NETWORK.
export const CELO_SEPOLIA_CHAIN_ID = CELO_NETWORKS.testnet.chainId;
// Celo Sepolia = 11142220 = 0xaa044c. (0xaa36a7 is ETHEREUM Sepolia
// 11155111 — using it made MetaMask report the wrong active chain to
// eth_signTypedData_v4 while displaying a network named "Celo Sepolia".)
export const CELO_SEPOLIA_CHAIN_HEX = CELO_NETWORKS.testnet.chainHex;
export const CELO_SEPOLIA_RPC = CELO_NETWORKS.testnet.rpc;

export function getProvider(): Eip1193Provider | null {
  return window.ethereum ?? null;
}

/**
 * Read the injected provider's active chain. Returns null when the provider
 * cannot report one — callers decide whether that is tolerable.
 */
export async function getChainId(): Promise<number | null> {
  const provider = getProvider();
  if (!provider) return null;
  try {
    const raw = await provider.request({ method: "eth_chainId" });
    if (typeof raw !== "string") return null;
    if (raw.startsWith("0x")) {
      const n = Number.parseInt(raw, 16);
      return Number.isSafeInteger(n) ? n : null;
    }
    const n = Number(raw);
    return Number.isSafeInteger(n) ? n : null;
  } catch {
    return null;
  }
}

export async function connectWallet(): Promise<string> {
  const provider = getProvider();
  if (!provider) throw new Error("No wallet detected — install a wallet with Celo support");
  const accounts = (await provider.request({ method: "eth_requestAccounts" })) as string[];
  if (!accounts?.length) throw new Error("Wallet returned no accounts");
  return accounts[0];
}

/** Switch (or add) the injected wallet to the given Celo network. */
export async function ensureCeloChain(network: CeloNetwork): Promise<void> {
  const provider = getProvider();
  if (!provider) return;
  try {
    await provider.request({
      method: "wallet_switchEthereumChain",
      params: [{ chainId: network.chainHex }],
    });
  } catch (err) {
    const code = (err as { code?: number })?.code;
    if (code === 4902) {
      await provider.request({
        method: "wallet_addEthereumChain",
        params: [
          {
            chainId: network.chainHex,
            chainName: network.label,
            nativeCurrency: { name: "CELO", symbol: "CELO", decimals: 18 },
            rpcUrls: [network.rpc],
            blockExplorerUrls: [network.explorer],
          },
        ],
      });
    } else {
      throw err;
    }
  }
  // wallet_switchEthereumChain resolving does NOT guarantee the chain changed
  // (dismissed prompts, provider quirks, a different injected wallet). Verify
  // the active chain before letting payment signing proceed.
  const chainId = await getChainId();
  if (chainId !== null && chainId !== network.chainId) {
    throw new Error(
      `Wallet is on chain ${chainId}; could not switch to ${network.label} (${network.chainId})`
    );
  }
}

/** Switch (or add) the injected wallet to the build-selected network. */
export async function ensureActiveCeloNetwork(): Promise<void> {
  return ensureCeloChain(ACTIVE_CELO_NETWORK);
}

/** Switch (or add) the injected wallet to Celo Sepolia. */
export async function ensureCeloSepolia(): Promise<void> {
  return ensureCeloChain(CELO_NETWORKS.testnet);
}

export async function personalSign(message: string, address: string): Promise<string> {
  const provider = getProvider();
  if (!provider) throw new Error("No wallet detected");
  // EIP-191: sign the UTF-8 message bytes directly.
  return (await provider.request({
    method: "personal_sign",
    params: [toHex(message), address],
  })) as string;
}

// Standard EIP-712 domain fields in canonical order. Wallets that hash the
// domain separator from `types.EIP712Domain` (MetaMask's eth-sig-util) produce
// a DIFFERENT digest when the entry is absent — @x402/evm omits it because
// viem doesn't need it, but the facilitator verifies the signature against
// viem's digest, so the wallet must sign the same one.
const EIP712_DOMAIN_FIELDS: ReadonlyArray<readonly [string, string]> = [
  ["name", "string"],
  ["version", "string"],
  ["chainId", "uint256"],
  ["verifyingContract", "address"],
];

function ensureEip712DomainType<T extends { domain: Record<string, unknown>; types: Record<string, unknown> }>(
  typedData: T
): T {
  const types = typedData.types;
  if (types && typeof types === "object" && "EIP712Domain" in types) return typedData;
  const domain = typedData.domain ?? {};
  const eip712Domain = EIP712_DOMAIN_FIELDS.filter(([name]) => name in domain).map(
    ([name, type]) => ({ name, type })
  );
  return { ...typedData, types: { EIP712Domain: eip712Domain, ...types } };
}

export async function signTypedDataV4(
  address: string,
  typedData: { domain: Record<string, unknown>; types: Record<string, unknown>; primaryType: string; message: Record<string, unknown> }
): Promise<`0x${string}`> {
  const provider = getProvider();
  if (!provider) throw new Error("No wallet detected");
  // The x402 EIP-712 domain carries the settlement chainId (Sepolia
  // 11142220 or mainnet 42220 depending on the server's X402_NETWORK);
  // wallets reject signing when their ACTIVE chain differs. Guard against
  // the payload's own domain.chainId — falling back to the build-selected
  // network — re-read immediately before signing so a chain change (or an
  // unverified earlier switch) produces a clear error here instead of an
  // opaque wallet -32603.
  const domainChainId = Number(typedData.domain?.chainId);
  const expectedChainId =
    Number.isSafeInteger(domainChainId) && domainChainId > 0
      ? domainChainId
      : ACTIVE_CELO_NETWORK.chainId;
  const expectedLabel =
    Object.values(CELO_NETWORKS).find((n) => n.chainId === expectedChainId)?.label ??
    ACTIVE_CELO_NETWORK.label;
  const chainId = await getChainId();
  if (chainId !== null && chainId !== expectedChainId) {
    throw new Error(
      `Wallet is on chain ${chainId} — payments require ${expectedLabel} (${expectedChainId})`
    );
  }
  // The x402 SDK puts BigInt values (uint256 fields like value/validAfter/
  // validBefore) into the EIP-712 message. JSON cannot carry BigInt, so
  // serialize them as decimal strings — the standard JSON transport for
  // uint256 in eth_signTypedData_v4 (wallets accept decimal strings).
  const serialized = JSON.stringify(ensureEip712DomainType(typedData), (_k, v) =>
    typeof v === "bigint" ? v.toString() : v
  );
  return (await provider.request({
    method: "eth_signTypedData_v4",
    params: [address, serialized],
  })) as `0x${string}`;
}

export interface WalletErrorInfo {
  name: string;
  message: string;
  code?: string | number;
  /** True when the user declined the wallet prompt — nothing was signed. */
  rejected: boolean;
}

/**
 * Normalize errors thrown by injected wallet providers. EIP-1193 providers
 * reject with plain objects ({code, message}), NOT Error instances — a bare
 * `err instanceof Error` check collapses them to "unknown error" and hides
 * the real reason (e.g. user rejection 4001, chain errors, RPC failures).
 */
export function describeWalletError(err: unknown): WalletErrorInfo {
  let name = "Error";
  let message = "";
  let code: string | number | undefined;

  if (err instanceof Error) {
    name = err.name || "Error";
    message = err.message;
  } else if (typeof err === "string") {
    message = err;
  } else if (err && typeof err === "object") {
    const e = err as Record<string, unknown>;
    const inner = e.error as Record<string, unknown> | undefined;
    if (typeof e.message === "string") message = e.message;
    if (!message && inner && typeof inner.message === "string") message = inner.message;
    if (e.code !== undefined) code = e.code as string | number;
    else if (inner?.code !== undefined) code = inner.code as string | number;
    if (typeof e.name === "string") name = e.name;
  }
  if (!message) message = "unknown wallet error";

  const rejected =
    code === 4001 ||
    code === 4100 ||
    code === "ACTION_REJECTED" ||
    /user rejected|rejected the request|request rejected|denied by user/i.test(message);

  return { name, message, code, rejected };
}

function toHex(text: string): string {
  const bytes = new TextEncoder().encode(text);
  return "0x" + Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export interface SiweConfig {
  domain: string;
  uri: string;
  chainId: number;
}

export interface SiweMessageParams {
  domain: string;
  address: string;
  statement?: string;
  uri: string;
  version: string;
  chainId: number;
  nonce: string;
  issuedAt?: string;
  expirationTime?: string;
  notBefore?: string;
  requestId?: string;
  resources?: string[];
}

/**
 * Build the EIP-4361 SIWE message locally.
 *
 * This reproduces `SiweMessage.prepareMessage()` byte-for-byte — including
 * the blank line between the statement and `URI:`. We deliberately do NOT
 * use the `siwe` npm package here: its constructor validates via
 * @spruceid/siwe-parser → apg-js, which requires Node's `buffer` builtin and
 * crashes in the browser bundle (Vite externalizes `buffer`). The backend
 * performs real SIWE verification; this is formatting only.
 */
export function buildSiweMessage(p: SiweMessageParams): string {
  // siwe-parser requires a strict EIP-55 checksummed address; wallets do not
  // guarantee casing (eth_requestAccounts may return lowercase). Normalize
  // here — getAddress throws a clear error on malformed input.
  const address = getAddress(p.address);
  const header = `${p.domain} wants you to sign in with your Ethereum account:`;
  let prefix = [header, address].join("\n");

  const suffix: string[] = [
    `URI: ${p.uri}`,
    `Version: ${p.version}`,
    `Chain ID: ${p.chainId}`,
    `Nonce: ${p.nonce}`,
  ];
  suffix.push(`Issued At: ${p.issuedAt ?? new Date().toISOString()}`);
  if (p.expirationTime) suffix.push(`Expiration Time: ${p.expirationTime}`);
  if (p.notBefore) suffix.push(`Not Before: ${p.notBefore}`);
  if (p.requestId) suffix.push(`Request ID: ${p.requestId}`);
  if (p.resources?.length) {
    suffix.push(["Resources:", ...p.resources.map((r) => `- ${r}`)].join("\n"));
  }

  prefix = [prefix, p.statement].join("\n\n");
  if (p.statement !== undefined) prefix += "\n";
  return [prefix, suffix.join("\n")].join("\n");
}

/**
 * Full SIWE login: nonce -> build message -> wallet sign -> verify.
 * Returns the customer record; the session cookie is set by the response.
 */
export async function siweLogin(
  address: string,
  cfg: SiweConfig
): Promise<{ id: string; walletAddress: string; createdAt: string }> {
  const { nonce } = (await endpoints.nonce()).data;
  const message = buildSiweMessage({
    domain: cfg.domain,
    address,
    statement: "Sign in to VerifiedData",
    uri: cfg.uri,
    version: "1",
    chainId: cfg.chainId,
    nonce,
    issuedAt: new Date().toISOString(),
  });
  const signature = await personalSign(message, address);
  const { data } = await endpoints.verify(message, signature);
  return data.customer;
}
