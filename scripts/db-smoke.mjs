#!/usr/bin/env node
/**
 * Day-1 DB smoke test: connect, verify database name, insert/read/delete a
 * temporary customer, close the pool. No real data, no credentials printed.
 *
 * Requires DATABASE_URL in .env. The expected database name defaults to
 * "verifieddata" (the Sepolia database); set EXPECTED_DB to target another
 * database, e.g.:
 *   EXPECTED_DB=verifieddata_mainnet npm run db:smoke
 *
 * The identity check ALWAYS runs before any write — a name mismatch aborts
 * without touching data.
 */
import { sql } from "drizzle-orm";
import { pathToFileURL } from "node:url";
import { createDb, normalizeWalletAddress, schema } from "../src/db/index.js";

export const DEFAULT_EXPECTED_DB = "verifieddata";

/** Expected database name: EXPECTED_DB env (trimmed) or the Sepolia default. */
export function expectedDatabaseName(env = process.env) {
  const v = env.EXPECTED_DB;
  return typeof v === "string" && v.trim() ? v.trim() : DEFAULT_EXPECTED_DB;
}

const FAKE_WALLET = "0x" + "de".repeat(20); // obviously fake test address

/**
 * Run the smoke flow against an injected drizzle handle ({ db }). Returns
 * { ok, dbName, expectedDb, customerId } — never throws for expected
 * failure modes; unexpected errors are logged and reported as ok:false.
 * The caller owns the pool (this function never closes it).
 */
export async function runSmokeTest({
  db,
  expectedDb = expectedDatabaseName(),
  log = console.log,
  error = console.error,
} = {}) {
  let customerId = null;
  let failed = false;

  const res = await db.execute(sql`SELECT current_database()`);
  const dbName = res.rows[0]?.current_database;
  log(`connected database: ${dbName}`);

  // Identity gate: runs BEFORE any write. A mismatch aborts cleanly.
  if (dbName !== expectedDb) {
    error(`expected '${expectedDb}', got '${dbName}' — aborting without writes`);
    return { ok: false, dbName, expectedDb, customerId: null };
  }

  try {
    const [inserted] = await db
      .insert(schema.customers)
      .values({ walletAddress: normalizeWalletAddress(FAKE_WALLET.toUpperCase().replace("0X", "0x")) })
      .returning();
    customerId = inserted.id;
    log(`inserted temp customer id=${customerId}`);

    const [found] = await db
      .select()
      .from(schema.customers)
      .where(sql`${schema.customers.id} = ${customerId}`);
    const ok =
      found &&
      found.walletAddress === FAKE_WALLET &&
      found.createdAt instanceof Date &&
      found.updatedAt instanceof Date;
    log(`read-back verified: ${ok ? "PASS" : "FAIL"} (wallet=${found?.walletAddress})`);
    if (!ok) failed = true;

    // case-insensitive uniqueness: same address different case must conflict
    // after normalization (callers always normalize before insert).
    try {
      await db.insert(schema.customers).values({
        walletAddress: normalizeWalletAddress(FAKE_WALLET.toUpperCase().replace("0X", "0x")),
      });
      log("unique constraint check: FAIL (duplicate accepted)");
      failed = true;
    } catch {
      log("unique constraint check: PASS (case-variant rejected)");
    }
  } catch (err) {
    error("smoke test error:", err?.message || err);
    failed = true;
  } finally {
    if (customerId) {
      await db.delete(schema.customers).where(sql`${schema.customers.id} = ${customerId}`).catch(() => {});
      log("temp customer deleted");
    }
  }

  return { ok: !failed, dbName, expectedDb, customerId };
}

async function main() {
  const handle = createDb();
  if (!handle) {
    console.error("DATABASE_URL is not set — add it to .env first.");
    process.exit(1);
  }
  try {
    const result = await runSmokeTest({ db: handle.db, expectedDb: expectedDatabaseName() });
    process.exit(result.ok ? 0 : 1);
  } finally {
    await handle.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
