import express from "express";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { config } from "./config.js";
import { metricsRouter } from "./routes/metrics.js";
import { dataChain } from "./routes/data.js";
import { createAgentAuthMiddleware } from "./verifier.js";
import { createPaymentGate } from "./payments.js";
import { createAuthRouter } from "./routes/auth.js";
import { createAgentsRouter } from "./routes/agents.js";
import { createAccountRouter } from "./routes/account.js";
import { catalogueRouter } from "./routes/catalogue.js";
import { createSelfRegistrationProvider } from "./registration.js";
import { createDb } from "./db/index.js";
import { agentMetadata } from "./agentIdentity.js";

// Dependency-injection seams: tests pass their own auth middleware and/or a
// fake facilitator so no real Self registry, passport, key or settlement is
// needed. `db` may be a drizzle instance; defaults build the real ones.
export function createApp({ agentAuth, facilitator, db, registration } = {}) {
  const app = express();
  const auth = agentAuth ?? createAgentAuthMiddleware();
  const paymentGate = createPaymentGate({ facilitator });
  const database = db ?? createDb()?.db ?? null;
  const regProvider = registration ?? createSelfRegistrationProvider();

  app.disable("x-powered-by");
  // Preserve raw body bytes: Self Agent ID signatures cover the exact body.
  app.use(
    express.json({
      verify: (req, _res, buf) => {
        req.rawBody = buf;
      },
    })
  );

  app.get("/health", (_req, res) => {
    res.json({ ok: true, service: "verifieddata" });
  });

  // ERC-8004 registration metadata (public — it is the agentURI registered
  // on-chain). Service endpoints are derived from the request host so they
  // always match the deployment that served the file.
  app.get("/agent.json", (req, res) => {
    const proto = req.get("x-forwarded-proto") || req.protocol;
    const origin = `${proto}://${req.get("host")}`;
    res.type("application/json").send(`${JSON.stringify(agentMetadata(origin), null, 2)}\n`);
  });

  // Customer wallet auth (SIWE). Separate from Self agent auth and x402 payer.
  app.use("/auth", createAuthRouter({ db: database }));

  // Customer-owned Self Agent registration (one agent per customer).
  app.use("/agents", createAgentsRouter({ db: database, registration: regProvider }));

  // Public metric catalogue (free + premium classification and pricing).
  app.use("/catalogue", catalogueRouter);

  // Customer payment history + API usage (SIWE session required).
  app.use(createAccountRouter({ db: database }));

  // Verified routes: every request must carry a valid Self Agent ID signature.
  app.use("/v1/metrics", auth, metricsRouter);

  // Per-metric route: free metrics pass through; premium metrics go through
  // the x402 payment gate inside dataChain. Registered at app level so the
  // x402 route pattern sees the full "/v1/data/<id>" path.
  app.get("/v1/data/:queryId", auth, ...dataChain({ paymentGate, db: database }));

  // Serve the built customer dashboard (web/) under /app — same origin,
  // so the HttpOnly SIWE cookie works without CORS. The /app prefix keeps
  // SPA routes from colliding with the JSON API (/payments, /usage, ...).
  const distDir = fileURLToPath(new URL("../web/dist/", import.meta.url));
  if (existsSync(distDir)) {
    const indexHtml = join(distDir, "index.html");
    app.get("/", (_req, res) => res.redirect("/app/"));
    app.use("/app", express.static(distDir));
    app.get(["/app", "/app/*"], (_req, res) => res.sendFile(indexHtml));
  }

  // 404 for unknown routes
  app.use((_req, res) => {
    res.status(404).json({ ok: false, error: "not found" });
  });

  // Safe error handler — never leak internals
  // eslint-disable-next-line no-unused-vars
  app.use((err, _req, res, _next) => {
    console.error("[server] unhandled error:", err?.message || err);
    res.status(500).json({ ok: false, error: "internal error" });
  });

  return app;
}

const isMain = process.argv[1] && import.meta.url === new URL(`file:///${process.argv[1].replace(/\\/g, "/")}`).href;

if (isMain) {
  const app = createApp();
  app.listen(config.port, () => {
    console.log(`VerifiedData listening on http://localhost:${config.port}`);
    console.log(`Analytics upstream: ${config.analyticsApiBase}`);
  });
}
