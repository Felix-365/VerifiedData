import { test } from "node:test";
import assert from "node:assert/strict";

/**
 * x402 network/asset configuration. config.js reads env at module load, so
 * each scenario imports a fresh instance via a unique query string.
 */

const SEPOLIA_USDC = "0x01C5C0122039549AD1493B8220cABEdD739BC44E";
const MAINNET_USDC = "0xcebA9300f2b948710d2653dD7B07f33A8B32118C";
let n = 0;

async function loadConfig(env = {}) {
  for (const key of ["X402_NETWORK", "X402_ASSET", "SIWE_CHAIN_ID"]) {
    // Set "" rather than deleting: config.js imports dotenv/config, which would
    // otherwise re-populate the key from .env on the next fresh module import.
    // Empty string is falsy, so config falls back to its defaults either way.
    process.env[key] = env[key] ?? "";
  }
  const { config } = await import(`../src/config.js?networks=${++n}`);
  return config;
}

test("defaults to Celo Sepolia when X402_NETWORK is unset", async () => {
  const c = await loadConfig();
  assert.equal(c.x402Network, "eip155:11142220");
  assert.equal(c.x402NetworkLabel, "Celo Sepolia");
  assert.equal(c.x402ChainId, 11142220);
  assert.equal(c.x402Asset, SEPOLIA_USDC);
  assert.equal(c.siweChainId, 11142220);
});

test("mainnet network selects mainnet USDC and chain", async () => {
  const c = await loadConfig({ X402_NETWORK: "eip155:42220" });
  assert.equal(c.x402Network, "eip155:42220");
  assert.equal(c.x402NetworkLabel, "Celo mainnet");
  assert.equal(c.x402ChainId, 42220);
  assert.equal(c.x402Asset, MAINNET_USDC);
  assert.equal(c.siweChainId, 42220);
});

test("explicit matching X402_ASSET is accepted (any casing)", async () => {
  const c = await loadConfig({
    X402_NETWORK: "eip155:42220",
    X402_ASSET: MAINNET_USDC.toLowerCase(),
  });
  assert.equal(c.x402Asset, MAINNET_USDC);
});

test("network/asset mismatch is rejected", async () => {
  await assert.rejects(
    loadConfig({ X402_NETWORK: "eip155:42220", X402_ASSET: SEPOLIA_USDC }),
    /X402_ASSET must be the Celo mainnet USDC/
  );
  await assert.rejects(
    loadConfig({ X402_NETWORK: "eip155:11142220", X402_ASSET: MAINNET_USDC }),
    /X402_ASSET must be the Celo Sepolia USDC/
  );
});

test("unsupported X402_NETWORK is rejected", async () => {
  await assert.rejects(
    loadConfig({ X402_NETWORK: "eip155:1" }),
    /X402_NETWORK must be one of/
  );
});

test("malformed X402_ASSET is rejected", async () => {
  await assert.rejects(
    loadConfig({ X402_NETWORK: "eip155:42220", X402_ASSET: "0x1234" }),
    /X402_ASSET must be a 0x-prefixed 20-byte address/
  );
});

test("empty SIWE_CHAIN_ID falls back to the network-derived chain", async () => {
  // `SIWE_CHAIN_ID=` in .env parses to "" — falsy, so it must NOT produce
  // Number("") === 0 and must fall back like an unset variable.
  const c = await loadConfig({
    X402_NETWORK: "eip155:42220",
    SIWE_CHAIN_ID: "",
  });
  assert.equal(c.siweChainId, 42220);
  const c2 = await loadConfig({ SIWE_CHAIN_ID: "" });
  assert.equal(c2.siweChainId, 11142220);
});

test("malformed SIWE_CHAIN_ID fails safe at startup", async () => {
  await assert.rejects(loadConfig({ SIWE_CHAIN_ID: "abc" }), /SIWE_CHAIN_ID/);
  await assert.rejects(loadConfig({ SIWE_CHAIN_ID: "0" }), /SIWE_CHAIN_ID/);
});

test("SIWE_CHAIN_ID overrides the network-derived default", async () => {
  const c = await loadConfig({
    X402_NETWORK: "eip155:42220",
    SIWE_CHAIN_ID: "42220",
  });
  assert.equal(c.siweChainId, 42220);
  const c2 = await loadConfig({
    X402_NETWORK: "eip155:42220",
    SIWE_CHAIN_ID: "999",
  });
  assert.equal(c2.siweChainId, 999);
});
