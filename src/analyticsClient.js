import { config } from "./config.js";

export class UpstreamError extends Error {
  constructor(message, { status, timedOut = false } = {}) {
    super(message);
    this.name = "UpstreamError";
    this.status = status ?? null;
    this.timedOut = timedOut;
  }
}

/**
 * GET a path on the analytics dashboard backend.
 * Returns the parsed JSON body. Throws UpstreamError on HTTP errors,
 * timeouts, network failures, or non-JSON responses.
 */
export async function analyticsGet(path) {
  const url = `${config.analyticsApiBase}${path}`;
  let res;
  try {
    res = await fetch(url, {
      method: "GET",
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(config.analyticsTimeoutMs),
    });
  } catch (err) {
    if (err?.name === "TimeoutError" || err?.name === "AbortError") {
      throw new UpstreamError("Analytics upstream timed out", { timedOut: true });
    }
    throw new UpstreamError("Analytics upstream unreachable");
  }

  if (!res.ok) {
    throw new UpstreamError(`Analytics upstream returned HTTP ${res.status}`, { status: res.status });
  }

  try {
    return await res.json();
  } catch {
    throw new UpstreamError("Analytics upstream returned invalid JSON", { status: res.status });
  }
}

/** Fetch the dashboard payload, optionally filtered by section. */
export function getDashboard(section) {
  const qs = section ? `?section=${encodeURIComponent(section)}` : "";
  return analyticsGet(`/api/dashboard${qs}`);
}

/** Fetch a single metric by Dune query ID (GET /api/query/:id upstream). */
export function getQuery(queryId) {
  return analyticsGet(`/api/query/${encodeURIComponent(queryId)}`);
}
