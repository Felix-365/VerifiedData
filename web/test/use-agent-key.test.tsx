import { describe, it, expect, vi, beforeEach } from "vitest";
import "fake-indexeddb/auto";
import { renderHook, waitFor, act } from "@testing-library/react";
import * as ed from "@noble/ed25519";
import { bytesToHex } from "viem";
import {
  deriveAgentAddress,
  toStoredAgentKey,
  type LoadedAgentKey,
} from "../src/agent/signer";
import { saveStoredAgentKey } from "../src/agent/keyStore";

/** Legacy Ed25519 credential fixture (pre-EVM-only stored records). */
async function makeEd25519Key(): Promise<LoadedAgentKey> {
  const { secretKey, publicKey } = await ed.keygenAsync();
  const pubHex = bytesToHex(publicKey).slice(2);
  const privHex = bytesToHex(secretKey).slice(2);
  return {
    keyType: "ed25519",
    address: deriveAgentAddress(pubHex),
    publicKeyHex: pubHex,
    secretKeyHex: privHex,
    signDigest: async (digest) =>
      bytesToHex(await ed.signAsync(digest, secretKey)) as `0x${string}`,
  };
}

// Mock the auth context — the hook only needs customer + status.
const authState = {
  customer: null as { id: string; walletAddress: string } | null,
  status: "anonymous" as "loading" | "anonymous" | "authenticated",
};
vi.mock("../src/auth/AuthContext", () => ({
  useAuth: () => authState,
}));

import { useAgentKey } from "../src/agent/useAgentKey";

const CUST_A = "cust-a-1111";
const CUST_B = "cust-b-2222";

beforeEach(async () => {
  authState.customer = null;
  authState.status = "anonymous";
  await new Promise<void>((resolve, reject) => {
    const req = indexedDB.deleteDatabase("verifieddata-agent-keys");
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
    req.onblocked = () => resolve();
  });
});

describe("useAgentKey", () => {
  it("reports none for an anonymous user", async () => {
    const { result } = renderHook(() => useAgentKey());
    await waitFor(() => expect(result.current.status).toBe("none"));
    expect(result.current.key).toBeNull();
  });

  it("auto-loads the customer's stored key after authentication", async () => {
    const key = await makeEd25519Key();
    await saveStoredAgentKey(CUST_A, toStoredAgentKey(CUST_A, key));

    authState.customer = { id: CUST_A, walletAddress: "0xabc" };
    authState.status = "authenticated";
    const { result } = renderHook(() => useAgentKey());

    await waitFor(() => expect(result.current.status).toBe("ready"));
    expect(result.current.persisted).toBe(true);
    expect(result.current.key!.address.toLowerCase()).toBe(key.address.toLowerCase());
  });

  it("never loads another customer's key", async () => {
    const keyA = await makeEd25519Key();
    const keyB = await makeEd25519Key();
    await saveStoredAgentKey(CUST_A, toStoredAgentKey(CUST_A, keyA));
    await saveStoredAgentKey(CUST_B, toStoredAgentKey(CUST_B, keyB));

    authState.customer = { id: CUST_B, walletAddress: "0xdef" };
    authState.status = "authenticated";
    const { result } = renderHook(() => useAgentKey());

    await waitFor(() => expect(result.current.status).toBe("ready"));
    expect(result.current.key!.publicKeyHex).toBe(keyB.publicKeyHex);
    expect(result.current.key!.publicKeyHex).not.toBe(keyA.publicKeyHex);
  });

  it("clears in-memory credentials when the customer logs out", async () => {
    const key = await makeEd25519Key();
    await saveStoredAgentKey(CUST_A, toStoredAgentKey(CUST_A, key));
    authState.customer = { id: CUST_A, walletAddress: "0xabc" };
    authState.status = "authenticated";

    const { result, rerender } = renderHook(() => useAgentKey());
    await waitFor(() => expect(result.current.status).toBe("ready"));
    expect(result.current.key).not.toBeNull();

    // Simulate logout.
    authState.customer = null;
    authState.status = "anonymous";
    rerender();
    await waitFor(() => expect(result.current.status).toBe("none"));
    expect(result.current.key).toBeNull();
    expect(result.current.persisted).toBe(false);
  });

  it("does not persist without explicit remember() consent", async () => {
    const key = await makeEd25519Key();
    authState.customer = { id: CUST_A, walletAddress: "0xabc" };
    authState.status = "authenticated";

    const { result } = renderHook(() => useAgentKey());
    await waitFor(() => expect(result.current.status).toBe("none"));

    // Ephemeral set — nothing written to IndexedDB.
    act(() => result.current.setEphemeral(key));
    expect(result.current.status).toBe("ready");
    expect(result.current.persisted).toBe(false);
    // A fresh load (simulating reload) finds nothing.
    expect(await loadStoredAgentKeyFor(CUST_A)).toBeNull();

    // Explicit consent persists it.
    await act(async () => {
      await result.current.remember(key);
    });
    expect(result.current.persisted).toBe(true);
    expect(await loadStoredAgentKeyFor(CUST_A)).not.toBeNull();
  });

  it("forget() removes stored credentials and clears state", async () => {
    const key = await makeEd25519Key();
    await saveStoredAgentKey(CUST_A, toStoredAgentKey(CUST_A, key));
    authState.customer = { id: CUST_A, walletAddress: "0xabc" };
    authState.status = "authenticated";

    const { result } = renderHook(() => useAgentKey());
    await waitFor(() => expect(result.current.status).toBe("ready"));

    await act(async () => {
      await result.current.forget();
    });
    expect(result.current.status).toBe("none");
    expect(result.current.key).toBeNull();
    expect(await loadStoredAgentKeyFor(CUST_A)).toBeNull();
  });
});

// Thin wrapper to avoid importing the store twice in assertions.
import { loadStoredAgentKey as loadStoredAgentKeyFor } from "../src/agent/keyStore";
