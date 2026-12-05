import { test } from "node:test";
import assert from "node:assert/strict";

// ERC8004_AGENT_ID is read from the environment at module load — set it
// BEFORE importing agentIdentity.js (separate test file = separate process).
process.env.ERC8004_AGENT_ID = "4242";

const { ERC8004_AGENT_ID, agentMetadata } = await import("../src/agentIdentity.js");

test("ERC8004_AGENT_ID env var publishes the registrations entry", () => {
  assert.equal(ERC8004_AGENT_ID, 4242);
  const doc = agentMetadata("https://verifieddata.example.com");
  assert.deepEqual(doc.registrations, [
    {
      agentId: 4242,
      agentRegistry: "eip155:42220:0x8004A169FB4a3325136EB29fA0ceB6D2e539a432",
    },
  ]);
});
