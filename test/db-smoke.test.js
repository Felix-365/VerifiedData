import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_EXPECTED_DB,
  expectedDatabaseName,
  runSmokeTest,
} from "../scripts/db-smoke.mjs";

const FAKE_WALLET = "0x" + "de".repeat(20);

/**
 * Fake drizzle handle: records write calls and simulates the customers
 * table's case-insensitive wallet uniqueness. No real connections.
 */
function fakeDb(dbName) {
  const calls = { insert: 0, select: 0, delete: 0 };
  const wallets = new Set();
  let nextId = 1;
  return {
    calls,
    async execute() {
      return { rows: [{ current_database: dbName }] };
    },
    insert() {
      return {
        values(v) {
          // Awaiting values() executes the insert (duplicate-check path);
          // .returning() executes it and yields rows (temp-customer path).
          const exec = async () => {
            calls.insert++;
            if (wallets.has(v.walletAddress)) {
              throw new Error('duplicate key value violates unique constraint');
            }
            wallets.add(v.walletAddress);
            const now = new Date();
            return [{ id: `cust-${nextId++}`, walletAddress: v.walletAddress, createdAt: now, updatedAt: now }];
          };
          return {
            returning: exec,
            then(onFulfilled, onRejected) {
              return exec().then(onFulfilled, onRejected);
            },
          };
        },
      };
    },
    select() {
      return {
        from() {
          return {
            async where() {
              calls.select++;
              const w = [...wallets][0];
              const now = new Date();
              return w ? [{ id: "cust-1", walletAddress: w, createdAt: now, updatedAt: now }] : [];
            },
          };
        },
      };
    },
    delete() {
      return {
        async where() {
          calls.delete++;
          wallets.clear();
        },
      };
    },
  };
}

const silent = { log: () => {}, error: () => {} };

test("expectedDatabaseName defaults to 'verifieddata'", () => {
  assert.equal(DEFAULT_EXPECTED_DB, "verifieddata");
  assert.equal(expectedDatabaseName({}), "verifieddata");
  assert.equal(expectedDatabaseName({ EXPECTED_DB: "" }), "verifieddata");
  assert.equal(expectedDatabaseName({ EXPECTED_DB: "   " }), "verifieddata");
});

test("expectedDatabaseName honors EXPECTED_DB (trimmed)", () => {
  assert.equal(
    expectedDatabaseName({ EXPECTED_DB: "verifieddata_mainnet" }),
    "verifieddata_mainnet"
  );
  assert.equal(
    expectedDatabaseName({ EXPECTED_DB: "  verifieddata_mainnet  " }),
    "verifieddata_mainnet"
  );
});

test("runSmokeTest accepts the Sepolia default database", async () => {
  const db = fakeDb("verifieddata");
  const result = await runSmokeTest({ db, ...silent });
  assert.equal(result.ok, true);
  assert.equal(result.dbName, "verifieddata");
  assert.equal(db.calls.insert, 2); // temp insert + rejected duplicate
  assert.equal(db.calls.delete, 1); // temp row cleaned up
});

test("runSmokeTest accepts verifieddata_mainnet via EXPECTED_DB", async () => {
  const db = fakeDb("verifieddata_mainnet");
  const result = await runSmokeTest({
    db,
    expectedDb: expectedDatabaseName({ EXPECTED_DB: "verifieddata_mainnet" }),
    ...silent,
  });
  assert.equal(result.ok, true);
  assert.equal(result.dbName, "verifieddata_mainnet");
  assert.equal(db.calls.insert, 2);
  assert.equal(db.calls.delete, 1);
});

test("runSmokeTest rejects an unexpected database name before any write", async () => {
  const db = fakeDb("verifieddata_staging");
  const result = await runSmokeTest({ db, ...silent }); // default expects 'verifieddata'
  assert.equal(result.ok, false);
  assert.equal(result.expectedDb, "verifieddata");
  assert.equal(result.dbName, "verifieddata_staging");
  assert.equal(db.calls.insert, 0);
  assert.equal(db.calls.select, 0);
  assert.equal(db.calls.delete, 0);
});

test("runSmokeTest rejects verifieddata when EXPECTED_DB targets mainnet", async () => {
  const db = fakeDb("verifieddata");
  const result = await runSmokeTest({
    db,
    expectedDb: expectedDatabaseName({ EXPECTED_DB: "verifieddata_mainnet" }),
    ...silent,
  });
  assert.equal(result.ok, false);
  assert.equal(result.expectedDb, "verifieddata_mainnet");
  assert.equal(db.calls.insert, 0);
  assert.equal(db.calls.delete, 0);
});

test("runSmokeTest reads EXPECTED_DB from process.env by default", async () => {
  const prev = process.env.EXPECTED_DB;
  process.env.EXPECTED_DB = "verifieddata_mainnet";
  try {
    const db = fakeDb("verifieddata_mainnet");
    const result = await runSmokeTest({ db, ...silent });
    assert.equal(result.ok, true);
  } finally {
    if (prev === undefined) delete process.env.EXPECTED_DB;
    else process.env.EXPECTED_DB = prev;
  }
});
