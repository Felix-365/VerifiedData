import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import {
  parseArgs,
  loadPayer,
  checkPaymentRequirements,
  decodePaymentResponse,
  main,
  METRIC_ID,
} from "../scripts/live-pay.mjs";
import { config } from "../src/config.js";
import { getMetricById } from "../src/metrics.config.js";
import { priceAssetAmount } from "../src/pricing.js";

function fixturePaymentRequired() {
  const metric = getMetricById(METRIC_ID);
  const amount = priceAssetAmount(metric);
  return {
    x402Version: 2,
    accepts: [
      {
        scheme: "exact",
        network: config.x402Network,
        amount: amount.amount,
        asset: amount.asset,
        payTo: config.x402PayTo,
        maxTimeoutSeconds: 300,
        extra: amount.extra,
      },
    ],
  };
}

test("parseArgs: dry-run by default, --execute opt-in", () => {
  assert.deepEqual(parseArgs([]), { execute: false });
  assert.deepEqual(parseArgs(["--execute"]), { execute: true });
  assert.deepEqual(parseArgs(["--other"]), { execute: false });
});

test("loadPayer: rejects missing/malformed/wrong-key", () => {
  assert.throws(() => loadPayer({}), /PAYER_PRIVATE_KEY/);
  assert.throws(() => loadPayer({ PAYER_PRIVATE_KEY: "nope" }), /malformed/);
  const foreignPk = generatePrivateKey();
  const foreign = privateKeyToAccount(foreignPk);
  // A well-formed key that derives a different address must abort.
  assert.throws(
    () => loadPayer({ PAYER_PRIVATE_KEY: foreignPk }),
    /derives/
  );
  assert.equal(foreign.address !== undefined, true);
});

test("loadPayer: valid key for expected address succeeds", () => {
  // Cannot fabricate EXPECTED_PAYER's key; verify happy path via injectable `expected`.
  const pk = generatePrivateKey();
  const acct = privateKeyToAccount(pk);
  const loaded = loadPayer({ PAYER_PRIVATE_KEY: pk }, acct.address);
  assert.equal(loaded.address.toLowerCase(), acct.address.toLowerCase());
});

test("checkPaymentRequirements: accepts a correct 402 quote", () => {
  const r = checkPaymentRequirements(fixturePaymentRequired());
  assert.equal(r.ok, true, r.problems.join(";"));
  assert.equal(r.accept.amount, "211250"); // 10 credits * 0.01625 * 1.30 * 1e6
});

test("checkPaymentRequirements: rejects wrong amount/network/payTo", () => {
  const bad = fixturePaymentRequired();
  bad.accepts[0].amount = "1";
  bad.accepts[0].network = "eip155:1";
  bad.accepts[0].payTo = "0x0000000000000000000000000000000000000001";
  const r = checkPaymentRequirements(bad);
  assert.equal(r.ok, false);
  assert.ok(r.problems.length >= 3);
  assert.equal(checkPaymentRequirements(null).ok, false);
  assert.equal(checkPaymentRequirements({ accepts: [] }).ok, false);
});

test("decodePaymentResponse: parses settlement header, handles garbage", () => {
  const payload = {
    success: true,
    transaction: "0xabc123",
    network: "eip155:11142220",
    payer: "0x9a44EC092Bc1Fb0B0AC9bF6E5687B1ef85Dd703c",
    secret: "should-not-survive",
  };
  const header = Buffer.from(JSON.stringify(payload)).toString("base64");
  const d = decodePaymentResponse(header);
  assert.equal(d.transaction, "0xabc123");
  assert.equal(d.payer, payload.payer);
  assert.equal(d.secret, undefined, "extra fields must not be propagated");
  assert.equal(decodePaymentResponse(null), null);
  assert.equal(decodePaymentResponse("!!!not-b64").malformed, true);
});

test("dry-run end-to-end against stub 402: passes without PAYER_PRIVATE_KEY", async () => {
  const pr = fixturePaymentRequired();
  const stub = http.createServer((req, res) => {
    res.writeHead(402, {
      "content-type": "application/json",
      "payment-required": Buffer.from(JSON.stringify(pr)).toString("base64"),
    });
    res.end(JSON.stringify({ error: "Payment required" }));
  });
  await new Promise((r) => stub.listen(0, "127.0.0.1", r));
  try {
    const env = {
      ...process.env,
      VD_BASE_URL: `http://127.0.0.1:${stub.address().port}`,
      PAYER_PRIVATE_KEY: undefined,
    };
    delete env.PAYER_PRIVATE_KEY;
    const code = await main([], env);
    assert.equal(code, 0);
  } finally {
    await new Promise((r) => stub.close(r));
  }
});

test("--execute without PAYER_PRIVATE_KEY aborts nonzero", async () => {
  const pr = fixturePaymentRequired();
  const stub = http.createServer((_req, res) => {
    res.writeHead(402, {
      "content-type": "application/json",
      "payment-required": Buffer.from(JSON.stringify(pr)).toString("base64"),
    });
    res.end(JSON.stringify({ error: "Payment required" }));
  });
  await new Promise((r) => stub.listen(0, "127.0.0.1", r));
  try {
    const env = { ...process.env, VD_BASE_URL: `http://127.0.0.1:${stub.address().port}` };
    delete env.PAYER_PRIVATE_KEY;
    const code = await main(["--execute"], env);
    assert.equal(code, 1);
  } finally {
    await new Promise((r) => stub.close(r));
  }
});
