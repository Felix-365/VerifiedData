import { describe, it, expect, vi, afterEach } from "vitest";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

// getSiweConfig reads the build-time network via the networks module, so
// tests that assert the default must re-import it with a controlled env —
// a local web/.env with VITE_CELO_NETWORK=mainnet must not leak in.
async function freshGetSiweConfig() {
  vi.resetModules();
  const m = await import("../src/auth/AuthContext");
  return m.getSiweConfig();
}

describe("getSiweConfig", () => {
  it("derives domain and uri from window.location by default", async () => {
    vi.stubEnv("VITE_CELO_NETWORK", "");
    const cfg = await freshGetSiweConfig();
    expect(cfg.domain).toBe(window.location.host);
    expect(cfg.uri).toBe(window.location.origin);
    expect(cfg.chainId).toBe(11142220);
  });

  it("honors VITE_SIWE_DOMAIN / VITE_SIWE_URI overrides", async () => {
    vi.stubEnv("VITE_CELO_NETWORK", "");
    vi.stubEnv("VITE_SIWE_DOMAIN", "siwe.example.com:8443");
    vi.stubEnv("VITE_SIWE_URI", "https://siwe.example.com");
    const cfg = await freshGetSiweConfig();
    expect(cfg.domain).toBe("siwe.example.com:8443");
    expect(cfg.uri).toBe("https://siwe.example.com");
    expect(cfg.chainId).toBe(11142220);
  });
});
