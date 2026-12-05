import { describe, it, expect, vi, afterEach } from "vitest";
import { getSiweConfig } from "../src/auth/AuthContext";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("getSiweConfig", () => {
  it("derives domain and uri from window.location by default", () => {
    const cfg = getSiweConfig();
    expect(cfg.domain).toBe(window.location.host);
    expect(cfg.uri).toBe(window.location.origin);
    expect(cfg.chainId).toBe(11142220);
  });

  it("honors VITE_SIWE_DOMAIN / VITE_SIWE_URI overrides", () => {
    vi.stubEnv("VITE_SIWE_DOMAIN", "siwe.example.com:8443");
    vi.stubEnv("VITE_SIWE_URI", "https://siwe.example.com");
    const cfg = getSiweConfig();
    expect(cfg.domain).toBe("siwe.example.com:8443");
    expect(cfg.uri).toBe("https://siwe.example.com");
    expect(cfg.chainId).toBe(11142220);
  });
});
