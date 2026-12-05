#!/usr/bin/env node
/**
 * Day-1 DB smoke test: connect, verify database name, insert/read/delete a
 * temporary customer, close the pool. No real data, no credentials printed.
 *
 * Requires DATABASE_URL in .env pointing at the local `verifieddata` DB.
 */
import { sql } from "drizzle-orm";
import { createDb, normalizeWalletAddress, schema } from "../src/db/index.js";

const handle = createDb();
if (!handle) {
  console.error("DATABASE_URL is not set — add it to .env first.");
  process.exit(1);
}
const { db, close } = handle;

const FAKE_WALLET = "0x" + "de".repeat(20); // obviously fake test address
let customerId = null;
let failed = false;

try {
  const res = await db.execute(sql`SELECT current_database()`);
  const dbName = res.rows[0].current_database;
  console.log(`connected database: ${dbName}`);
  if (dbName !== "verifieddata") {
    console.error(`expected 'verifieddata', got '${dbName}' — aborting without writes`);
    process.exit(1);
  }

  const [inserted] = await db
    .insert(schema.customers)
    .values({ walletAddress: normalizeWalletAddress(FAKE_WALLET.toUpperCase().replace("0X", "0x")) })
    .returning();
  customerId = inserted.id;
  console.log(`inserted temp customer id=${customerId}`);

  const [found] = await db
    .select()
    .from(schema.customers)
    .where(sql`${schema.customers.id} = ${customerId}`);
  const ok =
    found &&
    found.walletAddress === FAKE_WALLET &&
    found.createdAt instanceof Date &&
    found.updatedAt instanceof Date;
  console.log(`read-back verified: ${ok ? "PASS" : "FAIL"} (wallet=${found?.walletAddress})`);
  if (!ok) failed = true;

  // case-insensitive uniqueness: same address different case must conflict
  // after normalization (callers always normalize before insert).
  try {
    await db.insert(schema.customers).values({
      walletAddress: normalizeWalletAddress(FAKE_WALLET.toUpperCase().replace("0X", "0x")),
    });
    console.log("unique constraint check: FAIL (duplicate accepted)");
    failed = true;
  } catch {
    console.log("unique constraint check: PASS (case-variant rejected)");
  }
} catch (err) {
  console.error("smoke test error:", err?.message || err);
  failed = true;
} finally {
  if (customerId) {
    await db.delete(schema.customers).where(sql`${schema.customers.id} = ${customerId}`).catch(() => {});
    console.log("temp customer deleted");
  }
  await close();
}

process.exit(failed ? 1 : 0);
