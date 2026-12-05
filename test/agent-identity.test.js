import { test, before, after } from "node:test";
import assert from "node:assert/strict";

process.env.PORT = "4100";

let server;
let baseUrl;

before(async () => {
  const { createApp } = await import("../src/server.js");
  const agentAuth = (req, _res, next) => {
    req.agent = { agentId: 1n, address: "0x0000000000000000000000000000000000000001" };
    next();
  };
  const app = createApp({ agentAuth });
  await new Promise((r) => {
    server = app.listen(0, "127.0.0.1", r);
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((r) => server.close(r));
});

test("GET /agent.json serves ERC-8004 registration-v1 metadata", async () => {
  const res = await fetch(`${baseUrl}/agent.json`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") ?? "", /application\/json/);
  const doc = await res.json();
  assert.equal(doc.type, "https://eips.ethereum.org/EIPS/eip-8004#registration-v1");
  assert.equal(doc.name, "VerifiedData");
  assert.equal(doc.x402Support, true);
  assert.equal(doc.active, true);
  assert.ok(Array.isArray(doc.services) && doc.services.length >= 1);
  // Service endpoints derive from the request host.
  assert.ok(doc.services.every((s) => s.endpoint.startsWith(baseUrl)));
  // VerifiedData's public repository is linked.
  assert.ok(
    doc.external_links?.some(
      (l) => l.url === "https://github.com/Felix-365/VerifiedData"
    )
  );
  // Agent ID not yet registered -> no registrations entry (publish-first flow).
  assert.equal(doc.registrations, undefined);
});

test("GET /agent.json requires no auth", async () => {
  // createApp was built with a stub agentAuth, but /agent.json sits outside
  // every authenticated router — a bare request must still succeed.
  const res = await fetch(`${baseUrl}/agent.json`);
  assert.equal(res.status, 200);
});
