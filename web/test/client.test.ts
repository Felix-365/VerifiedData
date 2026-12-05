import { describe, it, expect, vi, afterEach } from "vitest";
import { api, endpoints, ApiError } from "../src/api/client";

afterEach(() => vi.unstubAllGlobals());

describe("api client", () => {
  it("sends credentials and parses JSON", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: true, nonce: "n1" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    );
    vi.stubGlobal("fetch", fetchMock);
    const { data } = await api.get<{ ok: boolean; nonce: string }>("/auth/nonce");
    expect(data.nonce).toBe("n1");
    expect(fetchMock).toHaveBeenCalledWith(
      "/auth/nonce",
      expect.objectContaining({ credentials: "include" })
    );
  });

  it("throws ApiError with status on failure", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ ok: false, error: "authentication required" }), { status: 401 })
      )
    );
    const err = await api.get("/payments").catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.status).toBe(401);
    expect(err.message).toBe("authentication required");
  });

  it("POST serializes JSON body", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    await api.post("/auth/verify", { message: "m", signature: "s" });
    const init = fetchMock.mock.calls[0][1] as RequestInit;
    expect(init.method).toBe("POST");
    expect(init.body).toBe(JSON.stringify({ message: "m", signature: "s" }));
    expect((init.headers as Record<string, string>)["content-type"]).toBe("application/json");
  });

  it("exportAgentKey posts to the registration export route", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: true, privateKey: "0xabc" }), { status: 200 })
    );
    vi.stubGlobal("fetch", fetchMock);
    const { data } = await endpoints.exportAgentKey("reg-123");
    expect(data.privateKey).toBe("0xabc");
    expect(fetchMock).toHaveBeenCalledWith(
      "/agents/registration/reg-123/export",
      expect.objectContaining({ method: "POST", credentials: "include" })
    );
  });
});
