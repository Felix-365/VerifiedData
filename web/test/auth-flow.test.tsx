import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor, fireEvent } from "@testing-library/react";
import { MemoryRouter, Routes, Route } from "react-router-dom";
import { AuthProvider, useAuth } from "../src/auth/AuthContext";
import Login from "../src/pages/Login";

const ADDR = "0x8f79Cc00adEe3E1B557f6210e16ff61Be7b9bBFd";
const CUSTOMER = { id: "cust-1", walletAddress: ADDR, createdAt: "2026-01-01T00:00:00Z" };

function jsonRes(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** Probe rendered on the "/" route — stands in for the authenticated app. */
function Home() {
  const { status, customer, error } = useAuth();
  return (
    <div>
      <span data-testid="status">{status}</span>
      <span data-testid="customer">{customer?.walletAddress ?? "none"}</span>
      {error && <span data-testid="error">{error}</span>}
    </div>
  );
}

function renderApp(initialPath = "/login") {
  return render(
    <MemoryRouter initialEntries={[initialPath]}>
      <AuthProvider>
        <Routes>
          <Route path="/login" element={<Login />} />
          <Route path="/" element={<Home />} />
        </Routes>
      </AuthProvider>
    </MemoryRouter>
  );
}

function mockFetch(handlers: { me?: () => Response; verifyStatus?: number }) {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    if (url.endsWith("/auth/me")) return handlers.me ? handlers.me() : jsonRes({ ok: false, error: "unauthenticated" }, 401);
    if (url.endsWith("/auth/nonce")) return jsonRes({ ok: true, nonce: "a".repeat(48) });
    if (url.endsWith("/auth/verify") && method === "POST") {
      return handlers.verifyStatus && handlers.verifyStatus !== 200
        ? jsonRes({ ok: false, error: "bad signature" }, handlers.verifyStatus)
        : jsonRes({ ok: true, customer: CUSTOMER });
    }
    return jsonRes({ ok: false, error: "not found" }, 404);
  });
}

function mockWallet() {
  const request = vi.fn(async ({ method }: { method: string }) => {
    if (method === "eth_requestAccounts") return [ADDR.toLowerCase()];
    if (method === "wallet_switchEthereumChain" || method === "wallet_addEthereumChain") return null;
    if (method === "personal_sign") return "0x" + "ab".repeat(65);
    return null;
  });
  window.ethereum = { request } as unknown as NonNullable<Window["ethereum"]>;
  return request;
}

beforeEach(() => {
  vi.unstubAllGlobals();
  delete window.ethereum;
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete window.ethereum;
});

describe("SIWE auth flow", () => {
  it("successful login transitions to the authenticated app and renders the customer", async () => {
    vi.stubGlobal("fetch", mockFetch({ me: () => jsonRes({ ok: false }, 401) }));
    mockWallet();
    renderApp("/login");

    // Anonymous: login page visible, not authenticated.
    expect(await screen.findByText(/Connect wallet & sign in/i)).toBeTruthy();

    fireEvent.click(screen.getByText(/Connect wallet & sign in/i));

    await waitFor(() => expect(screen.getByTestId("status").textContent).toBe("authenticated"));
    expect(screen.getByTestId("customer").textContent).toBe(ADDR);
    // Login route redirected away — the app home rendered instead.
    expect(screen.queryByText(/Connect wallet & sign in/i)).toBeNull();
  });

  it("page refresh restores the session via /auth/me", async () => {
    vi.stubGlobal("fetch", mockFetch({ me: () => jsonRes({ ok: true, customer: CUSTOMER }) }));
    mockWallet();
    renderApp("/");

    await waitFor(() => expect(screen.getByTestId("status").textContent).toBe("authenticated"));
    expect(screen.getByTestId("customer").textContent).toBe(ADDR);
  });

  it("failed login does not mark the user authenticated", async () => {
    vi.stubGlobal("fetch", mockFetch({ me: () => jsonRes({ ok: false }, 401), verifyStatus: 401 }));
    mockWallet();
    renderApp("/login");

    fireEvent.click(await screen.findByText(/Connect wallet & sign in/i));

    // Login page shows the error and stays put — no authenticated state.
    expect(await screen.findByText("bad signature")).toBeTruthy();
    expect(screen.getByText(/Connect wallet & sign in/i)).toBeTruthy();
    expect(screen.queryByTestId("status")).toBeNull(); // still on /login
  });
});
