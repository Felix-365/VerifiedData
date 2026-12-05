import { HTTPFacilitatorClient } from "@x402/core/server";
import {
  x402ResourceServer,
  x402HTTPResourceServer,
  paymentMiddlewareFromHTTPServer,
} from "@x402/express";
import { ExactEvmScheme } from "@x402/evm/exact/server";
import { config } from "./config.js";
import { getMetricById } from "./metrics.config.js";
import { priceAssetAmount, priceUsd } from "./pricing.js";

/**
 * x402 payment gate for premium metrics (Celo Sepolia or Celo mainnet).
 *
 * Facilitator auth: the official Celo x402 docs authenticate with the
 * `X-API-Key` header; we also send `Authorization: Bearer` for
 * compatibility with facilitator deployments that expect it.
 *
 * Order on the paid route:
 *   SelfAgentVerifier.auth() -> metricGuard (404/availability) -> paymentGate
 *     -> x402 paymentMiddleware -> handler
 *
 * paymentGate only engages the x402 middleware for tier==="premium" metrics;
 * free metrics pass straight through (they are still Self-verified).
 *
 * The facilitator client is injectable for tests ({verify, settle, getSupported}).
 */

const INIT_TIMEOUT_MS = 8000;

export function createPaymentGate({ facilitator } = {}) {
  let stack = null;
  let initPromise = null;

  function buildStack() {
    const fac =
      facilitator ||
      new HTTPFacilitatorClient({
        url: config.facilitatorUrl,
        createAuthHeaders: async () => ({
          verify: {
            Authorization: `Bearer ${config.facilitatorApiKey}`,
            "X-API-Key": config.facilitatorApiKey,
          },
          settle: {
            Authorization: `Bearer ${config.facilitatorApiKey}`,
            "X-API-Key": config.facilitatorApiKey,
          },
          supported: {
            Authorization: `Bearer ${config.facilitatorApiKey}`,
            "X-API-Key": config.facilitatorApiKey,
          },
        }),
      });

    const resourceServer = new x402ResourceServer(fac).register(
      config.x402Network,
      new ExactEvmScheme()
    );

    const httpServer = new x402HTTPResourceServer(resourceServer, {
      "GET /v1/data/:queryId": {
        accepts: [
          {
            scheme: "exact",
            // Dynamic price: resolved per request from the catalogue so each
            // metric carries its own credit-derived price.
            price: async (ctx) => {
              const id = Number(String(ctx.path || "").split("/").pop());
              const metric = getMetricById(id);
              if (!metric || metric.tier !== "premium") {
                throw new Error(`no premium price for queryId ${id}`);
              }
              return priceAssetAmount(metric);
            },
            network: config.x402Network,
            payTo: config.x402PayTo,
            maxTimeoutSeconds: 300,
          },
        ],
        description: "VerifiedData premium Celo analytics metric",
        mimeType: "application/json",
        unpaidResponseBody: (ctx) => {
          const id = Number(String(ctx.path || "").split("/").pop());
          const metric = getMetricById(id);
          return {
            contentType: "application/json",
            body: {
              error: "Payment required",
              queryId: id,
              metric: metric?.name ?? null,
              priceUsd: metric ? priceUsd(metric.credits) : null,
              note: `Pay the quoted USDC amount on ${config.x402NetworkLabel} (${config.x402Network}).`,
            },
          };
        },
      },
    });

    return {
      httpServer,
      middleware: paymentMiddlewareFromHTTPServer(httpServer, undefined, undefined, false),
    };
  }

  async function ensureReady() {
    if (!stack) stack = buildStack();
    if (!initPromise) {
      initPromise = Promise.race([
        stack.httpServer.initialize(),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error("facilitator init timed out")), INIT_TIMEOUT_MS)
        ),
      ]).catch((err) => {
        initPromise = null; // allow retry on next request
        throw err;
      });
    }
    await initPromise;
  }

  return async function paymentGate(req, res, next) {
    const metric = req.metric;
    if (!metric || metric.tier !== "premium") return next();

    if (!config.x402Configured) {
      return res
        .status(503)
        .json({ ok: false, error: "payments are not configured on this server" });
    }

    try {
      await ensureReady();
    } catch (err) {
      console.error("[x402] facilitator unavailable:", err?.message || err);
      return res.status(503).json({ ok: false, error: "payments temporarily unavailable" });
    }

    return stack.middleware(req, res, next);
  };
}
