/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** Build-time network selection: "testnet" (Celo Sepolia, default) or "mainnet". */
  readonly VITE_CELO_NETWORK?: string;
  /** SIWE EIP-4361 overrides; default to the page origin. */
  readonly VITE_SIWE_DOMAIN?: string;
  readonly VITE_SIWE_URI?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
