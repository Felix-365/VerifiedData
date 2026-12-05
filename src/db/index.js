import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { config } from "../config.js";
import * as schema from "./schema.js";

export { schema };

/**
 * Normalize an EVM wallet address to its canonical lowercase 0x form.
 * Throws on malformed input — callers must validate before insert.
 */
export function normalizeWalletAddress(address) {
  const a = String(address ?? "").trim();
  if (!/^0x[0-9a-fA-F]{40}$/.test(a)) {
    throw new Error("wallet address must be 0x + 40 hex chars");
  }
  return a.toLowerCase();
}

/**
 * Create a database handle. Injectable factory — nothing connects at import
 * time and nothing connects unless a connection string is supplied.
 *
 * @param {object} [opts]
 * @param {string} [opts.connectionString] defaults to config.databaseUrl
 * @param {pg.Pool} [opts.pool] reuse an existing pool (tests, embedding)
 * @returns {{ db: import("drizzle-orm/node-postgres").NodePgDatabase, pool: pg.Pool, close: () => Promise<void> } | null}
 *   null when no connection string is configured (DB features disabled).
 */
export function createDb({ connectionString, pool } = {}) {
  const url = connectionString ?? config.databaseUrl;
  if (!url) return null;
  const p = pool ?? new pg.Pool({ connectionString: url });
  const db = drizzle(p, { schema });
  return { db, pool: p, close: () => p.end() };
}
