import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { privateKeyToAccount } from "viem/accounts";
import { ApiError } from "../src/api/client";
import { importEvmAgentKey, type LoadedAgentKey } from "../src/agent/signer";
import Agent from "../src/pages/Agent";
import type { Agent as AgentRecord, AgentKeyRecovery } from "../src/api/client";

const mocks = vi.hoisted(() => ({
  agent: vi.fn(),
  exportAgentKey: vi.fn(),
  ed25519Challenge: vi.fn(),
  startRegistration: vi.fn(),
  registrationStatus: vi.fn(),
}));

vi.mock("../src/api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/api/client")>();
  return {
    ...actual,
    endpoints: { ...actual.endpoints, ...mocks },
  };
});

const creds = vi.hoisted(() => ({
  state: {
    status: "none" as "loading" | "none" | "ready" | "error",
    key: null as LoadedAgentKey | null,
    persisted: false,
    setEphemeral: vi.fn(),
    remember: vi.fn(),
    forget: vi.fn(),
    error: null as string | null,
  },
}));

vi.mock("../src/agent/useAgentKey", () => ({
  useAgentKey: () => creds.state,
}));

// Public Anvil test key — never used with real funds.
const TEST_KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
const TEST_ADDR = privateKeyToAccount(TEST_KEY).address;

function agentFixture(overrides: Partial<AgentRecord> = {}): AgentRecord {
  const now = new Date().toISOString();
  return {
    id: "agent-row-1",
    agentId: 115,
    agentAddress: TEST_ADDR,
    humanAddress: "0x00000000000000000000000000000000000000aa",
    network: "testnet",
    keyType: "secp256k1",
    agentKey: null,
    status: "registered",
    registeredAt: now,
    proofExpiresAt: null,
    createdAt: now,
    ...overrides,
  };
}

function recoveryFixture(overrides: Partial<AgentKeyRecovery> = {}): AgentKeyRecovery {
  return {
    registrationId: "reg-1",
    completedAt: new Date().toISOString(),
    ...overrides,
  };
}

function mockAgent(agent: AgentRecord, keyRecovery: AgentKeyRecovery | null = recoveryFixture()) {
  mocks.agent.mockResolvedValue({ data: { ok: true, agent, keyRecovery } });
}

function stubDownloads() {
  const createObjectURL = vi.fn().mockReturnValue("blob:verifieddata-test");
  const revokeObjectURL = vi.fn();
  const originalCreate = URL.createObjectURL;
  const originalRevoke = URL.revokeObjectURL;
  Object.defineProperty(URL, "createObjectURL", {
    value: createObjectURL,
    writable: true,
    configurable: true,
  });
  Object.defineProperty(URL, "revokeObjectURL", {
    value: revokeObjectURL,
    writable: true,
    configurable: true,
  });
  const clickSpy = vi
    .spyOn(HTMLAnchorElement.prototype, "click")
    .mockImplementation(() => {});
  return {
    createObjectURL,
    revokeObjectURL,
    clickSpy,
    restore() {
      Object.defineProperty(URL, "createObjectURL", {
        value: originalCreate,
        writable: true,
        configurable: true,
      });
      Object.defineProperty(URL, "revokeObjectURL", {
        value: originalRevoke,
        writable: true,
        configurable: true,
      });
      clickSpy.mockRestore();
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  creds.state.status = "none";
  creds.state.key = null;
  creds.state.persisted = false;
  creds.state.error = null;
  creds.state.setEphemeral.mockImplementation((key: LoadedAgentKey) => {
    creds.state.key = key;
    creds.state.persisted = false;
    creds.state.status = "ready";
  });
  creds.state.remember.mockImplementation(async (key?: LoadedAgentKey) => {
    creds.state.key = key ?? creds.state.key;
    creds.state.persisted = true;
    creds.state.status = "ready";
  });
  creds.state.forget.mockImplementation(async () => {
    creds.state.key = null;
    creds.state.persisted = false;
    creds.state.status = "none";
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Agent key management", () => {
  it("exports a linked key, validates the address, saves, and downloads a backup only after confirmation", async () => {
    const downloads = stubDownloads();
    try {
      mockAgent(agentFixture());
      mocks.exportAgentKey.mockResolvedValue({
        data: { ok: true, privateKey: TEST_KEY },
      });

      render(<Agent />);
      expect(await screen.findByText("Agent key management")).toBeTruthy();
      expect(screen.getByText("not found on this device")).toBeTruthy();

      fireEvent.click(
        screen.getByRole("button", { name: /export \/ recover agent key/i })
      );

      await waitFor(() =>
        expect(
          screen.getByRole("button", { name: /save on this device/i })
        ).toBeTruthy()
      );
      expect(mocks.exportAgentKey).toHaveBeenCalledWith("reg-1");
      expect(creds.state.setEphemeral).toHaveBeenCalled();
      expect(creds.state.forget).not.toHaveBeenCalled();
      expect(document.body.textContent).not.toContain(TEST_KEY);
      expect(document.body.textContent).not.toContain(TEST_KEY.slice(2));

      fireEvent.click(screen.getByRole("button", { name: /save on this device/i }));
      await waitFor(() => expect(creds.state.remember).toHaveBeenCalled());
      expect(creds.state.persisted).toBe(true);

      fireEvent.click(screen.getByRole("button", { name: /download backup/i }));
      expect(downloads.createObjectURL).not.toHaveBeenCalled();
      expect(
        screen.getByText(/anyone with this file can control/i)
      ).toBeTruthy();

      fireEvent.click(
        screen.getByRole("button", { name: /i understand — download backup/i })
      );
      expect(downloads.createObjectURL).toHaveBeenCalledTimes(1);
      const blob = downloads.createObjectURL.mock.calls[0][0] as Blob;
      expect(blob.size).toBe(TEST_KEY.length + 1);
      expect(downloads.revokeObjectURL).toHaveBeenCalledWith("blob:verifieddata-test");
    } finally {
      downloads.restore();
    }
  }, 15000);

  it("rejects an exported key whose derived address does not match the agent", async () => {
    mockAgent(agentFixture());
    mocks.exportAgentKey.mockResolvedValue({
      data: { ok: true, privateKey: "0x" + "11".repeat(32) },
    });

    render(<Agent />);
    expect(
      await screen.findByRole("button", { name: /export \/ recover agent key/i })
    ).toBeTruthy();
    fireEvent.click(
      screen.getByRole("button", { name: /export \/ recover agent key/i })
    );

    await waitFor(() =>
      expect(
        screen.getByText(/exported key does not match the registered agent address/i)
      ).toBeTruthy()
    );
    expect(
      screen.queryByRole("button", { name: /save on this device/i })
    ).toBeNull();
    expect(creds.state.remember).not.toHaveBeenCalled();
  });

  it("shows the expired Self export window and surfaces a 410 safely", async () => {
    const expiredAt = new Date(Date.now() - 31 * 60 * 1000).toISOString();
    mockAgent(agentFixture({ registeredAt: expiredAt }), recoveryFixture({ completedAt: expiredAt }));
    mocks.exportAgentKey.mockRejectedValue(
      new ApiError(
        410,
        "Self key export window has expired",
        { ok: false, error: "Self key export window has expired" },
        new Headers()
      )
    );

    render(<Agent />);
    expect(await screen.findByText(/window likely expired/i)).toBeTruthy();
    expect(
      screen.getByText(/this browser cannot recover signing credentials/i)
    ).toBeTruthy();

    fireEvent.click(
      screen.getByRole("button", { name: /export \/ recover agent key/i })
    );
    await waitFor(() =>
      expect(
        screen.getByText(/self's key export window has expired/i)
      ).toBeTruthy()
    );
    expect(creds.state.setEphemeral).not.toHaveBeenCalled();
  });

  it("does not offer Self export for Ed25519 agents", async () => {
    mockAgent(
      agentFixture({
        keyType: "ed25519",
        agentKey: "ab".repeat(32),
        agentAddress: "0x0000000000000000000000000000000000000ed2",
      }),
      null
    );

    render(<Agent />);
    expect(await screen.findByText(/ed25519 agent keys are generated/i)).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: /export \/ recover agent key/i })
    ).toBeNull();
    expect(mocks.exportAgentKey).not.toHaveBeenCalled();
  });

  it("backs up an already-saved local key without calling Self export", async () => {
    const downloads = stubDownloads();
    try {
      const localKey = await importEvmAgentKey(TEST_KEY);
      creds.state.status = "ready";
      creds.state.key = localKey;
      creds.state.persisted = true;
      mockAgent(agentFixture(), null);

      render(<Agent />);
      expect(await screen.findByText("saved on this device")).toBeTruthy();
      expect(
        screen.queryByRole("button", { name: /export \/ recover agent key/i })
      ).toBeNull();

      fireEvent.click(screen.getByRole("button", { name: /download backup/i }));
      fireEvent.click(
        screen.getByRole("button", { name: /i understand — download backup/i })
      );

      expect(downloads.createObjectURL).toHaveBeenCalledTimes(1);
      const blob = downloads.createObjectURL.mock.calls[0][0] as Blob;
      expect(blob.size).toBe(TEST_KEY.length + 1);
      expect(mocks.exportAgentKey).not.toHaveBeenCalled();
      expect(creds.state.forget).not.toHaveBeenCalled();
    } finally {
      downloads.restore();
    }
  });
});
