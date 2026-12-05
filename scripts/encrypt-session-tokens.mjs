#!/usr/bin/env node
/**
 * One-time conversion of legacy plaintext Self session tokens to the
 * encrypted format (enc:v1:...).
 *
 * Usage:
 *   node scripts/encrypt-session-tokens.mjs          # dry-run (default)
 *   node scripts/encrypt-session-tokens.mjs --apply  # perform conversion
 *
 * - DRY-RUN IS THE DEFAULT: reports how many rows would change. Nothing is
 *   written without --apply.
 * - Only rows whose self_session_token lacks the "enc:v1:" prefix are touched;
 *   already-encrypted and empty rows are skipped.
 * - Token VALUES are never printed — only counts.
 * - Requires DATABASE_URL and SELF_SESSION_ENCRYPTION_KEY in .env.
 * - Pending sessions remain valid: decryption passes plaintext through, so
 *   conversion is optional, not urgent.
 */
import { createDb, schema } from "../src/db/index.js";
import { encryptToken, isEncryptedToken, SessionEncryptionError } from "../src/sessionEncryption.js";
import { eq, sql } from "drizzle-orm";

const apply = process.argv.includes("--apply");

const handle = createDb();
if (!handle) {
  console.error("DATABASE_URL is not configured — nothing to do.");
  process.exit(1);
}

try {
  // Probe the key before touching rows.
  try {
    encryptToken("probe");
  } catch (err) {
    if (err instanceof SessionEncryptionError) {
      console.error("SELF_SESSION_ENCRYPTION_KEY missing or invalid — set it in .env first.");
      process.exit(1);
    }
    throw err;
  }

  const rows = await handle.db
    .select({ id: schema.registrationSessions.id, token: schema.registrationSessions.selfSessionToken })
    .from(schema.registrationSessions)
    .where(sql`${schema.registrationSessions.selfSessionToken} IS NOT NULL`);

  const legacy = rows.filter((r) => r.token && !isEncryptedToken(r.token));
  console.log(`registration_sessions rows scanned: ${rows.length}`);
  console.log(`already encrypted: ${rows.length - legacy.length}`);
  console.log(`legacy plaintext to convert: ${legacy.length}`);

  if (!apply) {
    console.log("\nDry run — re-run with --apply to convert. Token values are never printed.");
  } else {
    // Single transaction: either every legacy row is converted or none is —
    // an interrupted run cannot leave a half-converted, inconsistent state.
    // Re-running is safe: already-encrypted rows are skipped by the filter.
    await handle.db.transaction(async (tx) => {
      let done = 0;
      for (const row of legacy) {
        await tx
          .update(schema.registrationSessions)
          .set({ selfSessionToken: encryptToken(row.token), updatedAt: new Date() })
          .where(eq(schema.registrationSessions.id, row.id));
        done += 1;
      }
      console.log(`converted ${done} row(s) in one transaction.`);
    });
  }
} finally {
  await handle.close();
}
