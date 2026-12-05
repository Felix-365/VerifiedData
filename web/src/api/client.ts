/**
 * Centralized API client. Same-origin in dev (Vite proxy) and prod
 * (Express static). Always sends cookies for the SIWE session.
 */

export class ApiError extends Error {
  status: number;
  body: unknown;
  headers: Headers;
  constructor(status: number, message: string, body: unknown, headers: Headers) {
    super(message);
    this.status = status;
    this.body = body;
    this.headers = headers;
  }
}

async function request<T = unknown>(
  path: string,
  init: RequestInit = {}
): Promise<{ status: number; data: T; headers: Headers }> {
  const res = await fetch(path, {
    credentials: "include",
    ...init,
    headers: {
      ...(init.body ? { "content-type": "application/json" } : {}),
      ...(init.headers || {}),
    },
  });
  const text = await res.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  if (!res.ok) {
    const msg =
      (data as { error?: string })?.error ?? `request failed (${res.status})`;
    throw new ApiError(res.status, msg, data, res.headers);
  }
  return { status: res.status, data: data as T, headers: res.headers };
}

export const api = {
  get: <T = unknown>(path: string) => request<T>(path),
  post: <T = unknown>(path: string, body?: unknown) =>
    request<T>(path, { method: "POST", body: body === undefined ? undefined : JSON.stringify(body) }),
};

// ── Typed endpoint helpers ──────────────────────────────────────────────────

export interface Customer {
  id: string;
  walletAddress: string;
  createdAt: string;
}

export interface Agent {
  id: string;
  agentId: number;
  agentAddress: string;
  humanAddress: string;
  network: string;
  keyType: string;
  agentKey: string | null;
  status: string;
  registeredAt: string;
  proofExpiresAt: string | null;
  createdAt: string;
}

export interface AgentKeyRecovery {
  registrationId: string;
  completedAt: string;
}

export interface Registration {
  id: string;
  status: string;
  stage: string;
  deepLink: string | null;
  scanUrl: string | null;
  agentAddress: string | null;
  expiresAt: string;
  createdAt: string;
  humanInstructions?: string[];
}

export interface CatalogueMetric {
  queryId: number;
  name: string;
  tier: "free" | "premium";
  credits: number;
  priceUsd: number;
  priceBaseUnits: string | null;
}

export interface Catalogue {
  ok: boolean;
  pricing: { creditUsd: number; markup: number; note: string };
  unmappedPremium: string[];
  metrics: CatalogueMetric[];
}

export interface Payment {
  id: string;
  metricQueryId: number;
  selfAgentId: number | null;
  agentAddress: string | null;
  payerAddress: string | null;
  amountUnits: number | null;
  assetAddress: string | null;
  network: string | null;
  txHash: string | null;
  status: string;
  createdAt: string;
  settledAt: string | null;
}

export interface UsageEntry {
  id: string;
  metricQueryId: number;
  selfAgentId: number | null;
  agentAddress: string | null;
  paymentId: string | null;
  accessType: "free" | "paid";
  httpStatus: number;
  requestedAt: string;
  completedAt: string;
  durationMs: number;
}

export interface UsageSummary {
  totalRequests: number;
  freeRequests: number;
  paidRequests: number;
  errorResponses: number;
  settledPayments: number;
  totalPaidUnits: number;
  byMetric: { metricQueryId: number; requests: number; free: number; paid: number }[];
}

export const endpoints = {
  nonce: () => api.get<{ ok: boolean; nonce: string }>("/auth/nonce"),
  verify: (message: string, signature: string) =>
    api.post<{ ok: boolean; customer: Customer }>("/auth/verify", { message, signature }),
  me: () => api.get<{ ok: boolean; customer: Customer }>("/auth/me"),
  logout: () => api.post<{ ok: boolean }>("/auth/logout"),
  agent: () =>
    api.get<{ ok: boolean; agent: Agent | null; keyRecovery?: AgentKeyRecovery | null }>(
      "/agents"
    ),
  ed25519Challenge: (pubkey: string) =>
    api.post<{ ok: boolean; challengeHash: string; nonce?: string }>(
      "/agents/registration/ed25519-challenge",
      { pubkey }
    ),
  startRegistration: (opts?: {
    mode?: "linked" | "ed25519-linked";
    ed25519Pubkey?: string;
    ed25519Signature?: string;
  }) =>
    api.post<{ ok: boolean; registration: Registration }>(
      "/agents/registration/start",
      opts ?? {}
    ),
  registrationStatus: (id: string) =>
    api.get<{ ok: boolean; registration: Registration; agent?: Agent | null }>(
      `/agents/registration/${id}`
    ),
  exportAgentKey: (id: string) =>
    api.post<{ ok: boolean; privateKey: string }>(
      `/agents/registration/${id}/export`
    ),
  catalogue: () => api.get<Catalogue>("/catalogue"),
  payments: (limit = 20, offset = 0) =>
    api.get<{ ok: boolean; payments: Payment[]; limit: number; offset: number }>(
      `/payments?limit=${limit}&offset=${offset}`
    ),
  payment: (id: string) => api.get<{ ok: boolean; payment: Payment }>(`/payments/${id}`),
  usage: (limit = 20, offset = 0) =>
    api.get<{ ok: boolean; usage: UsageEntry[]; limit: number; offset: number }>(
      `/usage?limit=${limit}&offset=${offset}`
    ),
  usageSummary: () => api.get<{ ok: boolean; summary: UsageSummary }>("/usage/summary"),
};
