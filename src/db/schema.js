import { pgTable, uuid, varchar, text, integer, bigint, smallint, timestamp, uniqueIndex, index, jsonb } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";

/**
 * customers — VerifiedData accounts.
 * walletAddress is stored lowercase (see normalizeWalletAddress in ./index.js)
 * so EVM addresses differing only by case map to one customer.
 */
export const customers = pgTable("customers", {
  id: uuid("id").primaryKey().defaultRandom(),
  walletAddress: varchar("wallet_address", { length: 42 }).notNull().unique(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * auth_nonces — single-use SIWE nonces. Rows are deleted on successful
 * verification; expired rows are ignored and may be cleaned lazily.
 */
export const authNonces = pgTable("auth_nonces", {
  nonce: varchar("nonce", { length: 128 }).primaryKey(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * auth_sessions — server-side wallet-auth sessions. Only the SHA-256 hash of
 * the session token is stored; the raw token lives only in the HTTP-only cookie.
 */
export const authSessions = pgTable("auth_sessions", {
  id: uuid("id").primaryKey().defaultRandom(),
  customerId: uuid("customer_id")
    .notNull()
    .references(() => customers.id),
  tokenHash: varchar("token_hash", { length: 64 }).notNull().unique(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  revokedAt: timestamp("revoked_at", { withTimezone: true }),
});

/**
 * agents — one Self Agent per customer (VerifiedData policy, enforced by the
 * UNIQUE constraint on customer_id). The agent's private key is NEVER stored
 * here; only public identifiers.
 */
export const agents = pgTable("agents", {
  id: uuid("id").primaryKey().defaultRandom(),
  customerId: uuid("customer_id")
    .notNull()
    .unique()
    .references(() => customers.id),
  agentId: integer("agent_id").notNull().unique(), // Self on-chain NFT id
  agentAddress: varchar("agent_address", { length: 42 }).notNull().unique(),
  humanAddress: varchar("human_address", { length: 42 }).notNull(), // linked human wallet (normalized)
  network: varchar("network", { length: 16 }).notNull(),
  // "secp256k1" (EVM linked) or "ed25519". agentKey holds the Ed25519 public
  // key (64 hex, no 0x) for ed25519 agents; null for EVM agents whose identity
  // is the address itself. Public data only — never private key material.
  keyType: varchar("key_type", { length: 16 }).notNull().default("secp256k1"),
  agentKey: varchar("agent_key", { length: 64 }),
  status: varchar("status", { length: 16 }).notNull().default("registered"),
  registeredAt: timestamp("registered_at", { withTimezone: true }).notNull().defaultNow(),
  proofExpiresAt: timestamp("proof_expires_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * registration_sessions — pending Self Agent registrations. selfSessionToken
 * is the rotating bearer token from the Self API; it is required to poll
 * status and must never be returned to clients. The partial unique index
 * guarantees at most one 'pending' session per customer at the DB level.
 */
export const registrationSessions = pgTable(
  "registration_sessions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id),
    selfSessionToken: text("self_session_token").notNull(),
    status: varchar("status", { length: 16 }).notNull().default("pending"), // pending|completed|failed|expired
    deepLink: text("deep_link"),
    scanUrl: text("scan_url"),
    agentAddress: varchar("agent_address", { length: 42 }),
    // Ed25519 public key (64 hex, no 0x) submitted at start; carried into the
    // agents row on completion. Null for EVM linked registrations.
    agentPubkey: varchar("agent_pubkey", { length: 64 }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("registration_sessions_one_pending_per_customer")
      .on(t.customerId)
      .where(sql`${t.status} = 'pending'`),
  ]
);

/**
 * payments — persistent x402 payment ledger.
 *
 * Lifecycle: pending -> settled | failed | reconciliation_required.
 * A row is inserted (status 'pending') when a PAYMENT-SIGNATURE first arrives,
 * BEFORE facilitator settlement; the res 'finish' hook finalizes it.
 * paymentSignatureHash (sha256 of the raw header) is UNIQUE — it is the
 * dedup key that survives restarts. Raw signatures are never stored.
 * claimToken fences concurrent/takeover writers: only the request holding the
 * current token may finalize the row.
 * responseStatus/responseBody store the served response so a settled payment
 * can be replayed after a restart without a second settlement.
 * customerId/agentId are NULL for on-chain agents not registered to a
 * VerifiedData customer — ownership is never invented.
 */
export const payments = pgTable(
  "payments",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    customerId: uuid("customer_id").references(() => customers.id),
    agentId: uuid("agent_id").references(() => agents.id),
    selfAgentId: integer("self_agent_id"), // Self NFT id from req.agent.agentId
    agentAddress: varchar("agent_address", { length: 42 }),
    payerAddress: varchar("payer_address", { length: 42 }), // normalized lowercase
    metricQueryId: integer("metric_query_id").notNull(),
    amountUnits: bigint("amount_units", { mode: "number" }), // USDC base units
    assetAddress: varchar("asset_address", { length: 42 }),
    network: varchar("network", { length: 64 }),
    paymentSignatureHash: varchar("payment_signature_hash", { length: 64 }).notNull(),
    txHash: varchar("tx_hash", { length: 66 }),
    status: varchar("status", { length: 24 }).notNull().default("pending"),
    claimToken: uuid("claim_token").notNull().defaultRandom(),
    responseStatus: smallint("response_status"),
    responseBody: jsonb("response_body"),
    error: text("error"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    settledAt: timestamp("settled_at", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("payments_signature_hash_unique").on(t.paymentSignatureHash),
    index("payments_customer_created").on(t.customerId, t.createdAt),
    index("payments_agent").on(t.agentId),
  ]
);

/**
 * usage_logs — per-request API usage for /v1/data/:queryId.
 * One row per request that reached the data handler (free and paid).
 * paymentId links paid requests to their payments row; NULL for free.
 * No request/response bodies, signatures or headers are stored here.
 */
export const usageLogs = pgTable(
  "usage_logs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    customerId: uuid("customer_id").references(() => customers.id),
    agentId: uuid("agent_id").references(() => agents.id),
    selfAgentId: integer("self_agent_id"),
    agentAddress: varchar("agent_address", { length: 42 }),
    paymentId: uuid("payment_id").references(() => payments.id),
    metricQueryId: integer("metric_query_id").notNull(),
    accessType: varchar("access_type", { length: 8 }).notNull(), // free|paid
    httpStatus: smallint("http_status").notNull(),
    requestedAt: timestamp("requested_at", { withTimezone: true }).notNull(),
    completedAt: timestamp("completed_at", { withTimezone: true }).notNull(),
    durationMs: integer("duration_ms").notNull(),
  },
  (t) => [
    index("usage_logs_customer_created").on(t.customerId, t.requestedAt),
    index("usage_logs_payment").on(t.paymentId),
  ]
);
