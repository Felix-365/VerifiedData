/**
 * Central Celo network configuration for the frontend.
 *
 * The active network is chosen at BUILD time via VITE_CELO_NETWORK:
 *   testnet  (default) = Celo Sepolia  — preserves the existing experience
 *   mainnet            = Celo mainnet  — production migration target
 *
 * Payment records carry their own CAIP-2 network id (eip155:...), so
 * explorers/labels for historical rows resolve per-record, not per-build.
 */

export interface CeloNetwork {
  key: "testnet" | "mainnet";
  chainId: number;
  chainHex: `0x${string}`;
  /** Display name, e.g. "Celo Sepolia" / "Celo mainnet". */
  label: string;
  rpc: string;
  /** Block explorer origin (celoscan). */
  explorer: string;
  /** Canonical USDC settlement asset for x402 payments. */
  usdc: `0x${string}`;
  /** CAIP-2 network id used in x402 requirements and payment records. */
  x402Network: `eip155:${number}`;
}

export const CELO_NETWORKS: Record<"testnet" | "mainnet", CeloNetwork> = {
  testnet: {
    key: "testnet",
    chainId: 11142220,
    chainHex: "0xaa044c",
    label: "Celo Sepolia",
    rpc: "https://forno.celo-sepolia.celo-testnet.org",
    explorer: "https://sepolia.celoscan.io",
    usdc: "0x01C5C0122039549AD1493B8220cABEdD739BC44E",
    x402Network: "eip155:11142220",
  },
  mainnet: {
    key: "mainnet",
    chainId: 42220,
    chainHex: "0xa4ec",
    label: "Celo mainnet",
    rpc: "https://forno.celo.org",
    explorer: "https://celoscan.io",
    usdc: "0xcebA9300f2b948710d2653dD7B07f33A8B32118C",
    x402Network: "eip155:42220",
  },
};

const raw = (import.meta.env.VITE_CELO_NETWORK ?? "testnet").toLowerCase();
if (raw !== "testnet" && raw !== "mainnet") {
  console.warn(`[networks] unknown VITE_CELO_NETWORK="${raw}" — falling back to testnet`);
}
export const ACTIVE_CELO_NETWORK: CeloNetwork =
  CELO_NETWORKS[raw === "mainnet" ? "mainnet" : "testnet"];

/** Resolve a CAIP-2 x402 network id ("eip155:42220") to its config. */
export function networkByX402(
  x402Network: string | null | undefined
): CeloNetwork | undefined {
  if (!x402Network) return undefined;
  return Object.values(CELO_NETWORKS).find((n) => n.x402Network === x402Network);
}

/** Display label for a CAIP-2 network id; falls back to the raw id. */
export function networkLabel(x402Network: string | null | undefined): string {
  return networkByX402(x402Network)?.label ?? x402Network ?? "unknown network";
}

/** Explorer transaction URL for a CAIP-2 network id, or null if unknown. */
export function explorerTxUrl(
  x402Network: string | null | undefined,
  txHash: string
): string | null {
  const net = networkByX402(x402Network);
  return net ? `${net.explorer}/tx/${txHash}` : null;
}
