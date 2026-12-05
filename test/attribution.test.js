import { test } from "node:test";
import assert from "node:assert/strict";
import { codeFromRepo } from "@celo/attribution-tags";
import {
  ATTRIBUTION_REPO,
  APP_ATTRIBUTION_CODE,
  builderServiceCodes,
  builderCodeDeclaration,
} from "../src/attribution.js";

test("app attribution code is derived deterministically from the repo slug", () => {
  assert.equal(ATTRIBUTION_REPO, "Felix-365/VerifiedData");
  assert.equal(APP_ATTRIBUTION_CODE, codeFromRepo("Felix-365/VerifiedData"));
  assert.equal(APP_ATTRIBUTION_CODE, "celo_3a0960c1107f");
});

test("builderCodeDeclaration exposes the app code as `a` with empty `s` by default", () => {
  const decl = builderCodeDeclaration();
  assert.equal(decl.info.a, APP_ATTRIBUTION_CODE);
  assert.equal(decl.info.s, undefined);
  assert.ok(decl.schema);
});

test("X402_BUILDER_SERVICE_CODES populates server service codes", () => {
  const prev = process.env.X402_BUILDER_SERVICE_CODES;
  try {
    process.env.X402_BUILDER_SERVICE_CODES = " celo_dep1 , celo_dep2 ,, ";
    assert.deepEqual(builderServiceCodes(), ["celo_dep1", "celo_dep2"]);
    const decl = builderCodeDeclaration();
    assert.deepEqual(decl.info.s, ["celo_dep1", "celo_dep2"]);

    delete process.env.X402_BUILDER_SERVICE_CODES;
    assert.deepEqual(builderServiceCodes(), []);
  } finally {
    if (prev === undefined) delete process.env.X402_BUILDER_SERVICE_CODES;
    else process.env.X402_BUILDER_SERVICE_CODES = prev;
  }
});
