#!/usr/bin/env node
/**
 * One-off operator script: link an EXISTING, already-registered Self Agent to
 * an existing VerifiedData customer. No Self registration is initiated, no
 * blockchain transaction is sent, no migrations are run.
 *
 * Safety gates (ALL must pass before the single INSERT):
 *   1. Customer exists for the verified human wallet (read from Postgres).
 *   2. Customer has no agent yet (one-customer-one-agent preserved).
 *   3. No agents row already holds this agentId or agentAddress.
 *   4. Self public API: the human wallet owns agentId with the expected
 *      agentAddress, isVerified, hasHumanProof, isProofFresh.
 *   5. getAgentInfo cross-check on the same fields + proofExpiresAt.
 *
 * Prints only non-secret fields. Idempotent: if the relationship already
 * exists it reports ALREADY LINKED and inserts nothing.
 */
import { eq, or } from "drizzle-orm";
import { SelfAgent, getAgentInfo } from "@selfxyz/agent-sdk";
import { createDb, normalizeWalletAddress, schema } from "../src/db/index.js";
import { config } from "../src/config.js";

// Operator-supplied constants for THIS link only — verified against the
// Self API below before anything is written.
const HUMAN_WALLET = "0x9a44EC092Bc1Fb0B0AC9bF6E5687B1ef85Dd703c";
const AGENT_ID = 100;
const AGENT_ADDRESS = "0x8f79Cc00adEe3E1B557f6210e16ff61Be7b9bBFd";

const results = [];
const check = (name, ok, detail = "") => {
  results.push(ok);
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  ${detail}` : ""}`);
  if (!ok) throw new Error(`gate failed: ${name}`);
};

const handle = createDb();
if (!handle) {
  console.error("DATABASE_URL is not set — aborting.");
  process.exit(1);
}
const { db, close } = handle;

try {
  // ── Gate 1: customer lookup by verified human wallet ──
  const human = normalizeWalletAddress(HUMAN_WALLET);
  const customers = await db
    .select()
    .from(schema.customers)
    .where(eq(schema.customers.walletAddress, human));
  check("customer exists for human wallet", customers.length === 1, `wallet=${human}`);
  const customer = customers[0];
  console.log(`  customerId=${customer.id} createdAt=${customer.createdAt.toISOString()}`);

  // ── Gate 2: idempotency — same relationship already linked? ──
  const agentAddrEarly = normalizeWalletAddress(AGENT_ADDRESS);
  const own = await db
    .select()
    .from(schema.agents)
    .where(eq(schema.agents.customerId, customer.id));
  if (own.length) {
    const same = own[0].agentId === AGENT_ID && own[0].agentAddress === agentAddrEarly;
    if (same) {
      console.log("ALREADY LINKED — identical relationship exists, nothing to do.");
      console.log(`  agentRowId=${own[0].id} agentId=${own[0].agentId} status=${own[0].status}`);
      await close();
      process.exit(0);
    }
    check("customer has no existing agent", false, "customer already linked to a different agent");
  }
  check("customer has no existing agent", true);

  // ── Gate 3: agentId/agentAddress unclaimed ──
  const agentAddr = agentAddrEarly;
  const conflicts = await db
    .select({ agentId: schema.agents.agentId, agentAddress: schema.agents.agentAddress })
    .from(schema.agents)
    .where(or(eq(schema.agents.agentId, AGENT_ID), eq(schema.agents.agentAddress, agentAddr)));
  check("no conflicting agent row", conflicts.length === 0);

  // ── Gate 4: Self API — human owns this verified agent ──
  const forHuman = await SelfAgent.getAgentsForHuman(HUMAN_WALLET, {
    network: config.selfAgentNetwork,
  });
  const listed = (forHuman?.agents ?? []).find(
    (a) => Number(a.agentId) === AGENT_ID
  );
  check("Self API lists agent for human", Boolean(listed));
  check(
    "agentAddress matches",
    String(listed.agentAddress).toLowerCase() === agentAddr,
    `api=${listed.agentAddress}`
  );
  check("isVerified", listed.isVerified === true);
  check("hasHumanProof", listed.hasHumanProof === true);
  check("isProofFresh", listed.isProofFresh === true);
  check(
    "human wallet matches customer",
    String(forHuman.humanAddress).toLowerCase() === human
  );

  // ── Gate 5: getAgentInfo cross-check ──
  const info = await getAgentInfo(AGENT_ID, { network: config.selfAgentNetwork });
  check("getAgentInfo agentAddress matches", String(info.agentAddress).toLowerCase() === agentAddr);
  check("getAgentInfo isVerified", info.isVerified === true);
  check("getAgentInfo hasHumanProof", info.hasHumanProof === true);
  check("getAgentInfo isProofFresh", info.isProofFresh === true);
  const proofExpiresAt = info.proofExpiresAt ? new Date(info.proofExpiresAt) : null;
  if (proofExpiresAt && Number.isNaN(proofExpiresAt.getTime())) {
    throw new Error("getAgentInfo returned an unparseable proofExpiresAt");
  }
  console.log(`  proofExpiresAt=${proofExpiresAt?.toISOString() ?? "unknown"}`);

  // ── Insert (idempotent) ──
  const inserted = await db.transaction(async (tx) => {
    const rows = await tx
      .insert(schema.agents)
      .values({
        customerId: customer.id,
        agentId: AGENT_ID,
        agentAddress: agentAddr,
        humanAddress: human,
        network: config.selfAgentNetwork,
        keyType: "secp256k1",
        agentKey: null,
        status: "registered",
        registeredAt: new Date(),
        proofExpiresAt,
      })
      .onConflictDoNothing()
      .returning();
    return rows[0] ?? null;
  });

  if (inserted) {
    console.log("LINKED — inserted agents row:");
    console.log(`  id=${inserted.id}`);
    console.log(`  customerId=${inserted.customerId}`);
    console.log(`  agentId=${inserted.agentId}`);
    console.log(`  agentAddress=${inserted.agentAddress}`);
    console.log(`  humanAddress=${inserted.humanAddress}`);
    console.log(`  network=${inserted.network} keyType=${inserted.keyType} status=${inserted.status}`);
    console.log(`  proofExpiresAt=${inserted.proofExpiresAt?.toISOString() ?? "null"}`);
  } else {
    // Conflict swallowed by ON CONFLICT — verify it is the SAME relationship.
    const [existing] = await db
      .select()
      .from(schema.agents)
      .where(eq(schema.agents.customerId, customer.id));
    if (existing && existing.agentId === AGENT_ID && existing.agentAddress === agentAddr) {
      console.log("ALREADY LINKED — identical relationship exists, nothing inserted.");
      console.log(`  agentRowId=${existing.id} agentId=${existing.agentId} status=${existing.status}`);
    } else {
      throw new Error("insert conflicted with a different relationship — aborting");
    }
  }

  console.log(`\n${results.filter(Boolean).length}/${results.length} gates passed`);
} catch (err) {
  console.error("\nABORTED:", err?.message || err);
  process.exitCode = 1;
} finally {
  await close();
}
