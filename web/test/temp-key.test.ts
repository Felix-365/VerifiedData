import { describe, it, expect, beforeEach } from "vitest";
import {
  TEMP_AGENT_KEY_TTL_MS,
  setTempAgentKey,
  getTempAgentKey,
  takeExpiredTempAgentKey,
  clearTempAgentKey,
  tempAgentKeyRemainingMs,
} from "../src/agent/tempKey";
import type { LoadedAgentKey } from "../src/agent/signer";

const fakeKey: LoadedAgentKey = {
  keyType: "secp256k1",
  address: "0x00000000000000000000000000000000000000aa",
  secretKeyHex: "ab".repeat(32),
  signDigest: async () => ("0x" + "00".repeat(65)) as `0x${string}`,
};

const AGENT_ADDRESS = "0x00000000000000000000000000000000000000bb";

beforeEach(() => {
  clearTempAgentKey();
});

describe("temporary agent key store", () => {
  it("returns null when nothing was stored", () => {
    expect(getTempAgentKey()).toBeNull();
    expect(takeExpiredTempAgentKey()).toBeNull();
  });

  it("stores and returns a live entry with its agent address", () => {
    const now = 1_000_000;
    setTempAgentKey({ key: fakeKey, agentAddress: AGENT_ADDRESS }, now);
    const entry = getTempAgentKey(now + 1000);
    expect(entry?.key).toBe(fakeKey);
    expect(entry?.agentAddress).toBe(AGENT_ADDRESS);
    expect(entry?.createdAt).toBe(now);
  });

  it("expires entries after the TTL and reports them once", () => {
    const now = 1_000_000;
    setTempAgentKey({ key: fakeKey, agentAddress: AGENT_ADDRESS }, now);

    expect(getTempAgentKey(now + TEMP_AGENT_KEY_TTL_MS - 1)).not.toBeNull();
    expect(getTempAgentKey(now + TEMP_AGENT_KEY_TTL_MS)).toBeNull();

    const expired = takeExpiredTempAgentKey();
    expect(expired?.agentAddress).toBe(AGENT_ADDRESS);
    // Reported only once.
    expect(takeExpiredTempAgentKey()).toBeNull();
    expect(getTempAgentKey(now + TEMP_AGENT_KEY_TTL_MS + 1)).toBeNull();
  });

  it("clearTempAgentKey drops live and expired entries", () => {
    const now = 1_000_000;
    setTempAgentKey({ key: fakeKey, agentAddress: AGENT_ADDRESS }, now);
    getTempAgentKey(now + TEMP_AGENT_KEY_TTL_MS);
    clearTempAgentKey();
    expect(takeExpiredTempAgentKey()).toBeNull();
  });

  it("computes remaining time clamped at zero", () => {
    const now = 1_000_000;
    setTempAgentKey({ key: fakeKey, agentAddress: AGENT_ADDRESS }, now);
    const entry = getTempAgentKey(now)!;
    expect(tempAgentKeyRemainingMs(entry, now + 60_000)).toBe(
      TEMP_AGENT_KEY_TTL_MS - 60_000,
    );
    expect(
      tempAgentKeyRemainingMs(entry, now + TEMP_AGENT_KEY_TTL_MS + 5000),
    ).toBe(0);
  });
});
