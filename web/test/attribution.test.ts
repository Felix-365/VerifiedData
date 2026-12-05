import { describe, it, expect } from "vitest";
import { codeFromRepo, toDataSuffix } from "@celo/attribution-tags";
import {
  ATTRIBUTION_REPO,
  VERIFIEDDATA_ATTRIBUTION_CODE,
  EXTRA_ATTRIBUTION_CODES,
  ATTRIBUTION_CODES,
  parseAttributionCodes,
} from "../src/attribution";

// The retired CeloJudge code must never appear in defaults.
const CELOJUDGE_CODE = "celo_788d5bdd9094";

describe("VerifiedData attribution code", () => {
  it("is derived deterministically from the repository slug", () => {
    expect(ATTRIBUTION_REPO).toBe("Felix-365/VerifiedData");
    expect(VERIFIEDDATA_ATTRIBUTION_CODE).toBe(codeFromRepo("Felix-365/VerifiedData"));
    expect(codeFromRepo("Felix-365/VerifiedData")).toBe(codeFromRepo("Felix-365/VerifiedData"));
    expect(VERIFIEDDATA_ATTRIBUTION_CODE).toBe("celo_3a0960c1107f");
  });
});

describe("ATTRIBUTION_CODES", () => {
  it("contains only VerifiedData's own code by default", () => {
    expect(ATTRIBUTION_CODES).toEqual([VERIFIEDDATA_ATTRIBUTION_CODE]);
    expect(ATTRIBUTION_CODES).not.toContain(CELOJUDGE_CODE);
    expect(EXTRA_ATTRIBUTION_CODES).toEqual([]);
  });

  it("encodes the code into a single ERC-8021 suffix", () => {
    const suffix = toDataSuffix(ATTRIBUTION_CODES);
    const body = suffix.slice(2).toLowerCase();
    const hex = (s: string) => Buffer.from(s, "utf8").toString("hex");
    expect(body).toContain(hex(VERIFIEDDATA_ATTRIBUTION_CODE));
    expect(body).not.toContain(hex(CELOJUDGE_CODE));
    expect(body.endsWith("80218021802180218021802180218021")).toBe(true);
  });
});

describe("parseAttributionCodes", () => {
  it("parses comma-separated lists with trim + dedupe", () => {
    expect(parseAttributionCodes(" celo_aaa , celo_bbb ,,celo_aaa ")).toEqual([
      "celo_aaa",
      "celo_bbb",
    ]);
  });

  it("returns [] for empty/unset input", () => {
    expect(parseAttributionCodes("")).toEqual([]);
    expect(parseAttributionCodes("   ")).toEqual([]);
    expect(parseAttributionCodes(null)).toEqual([]);
    expect(parseAttributionCodes(undefined)).toEqual([]);
  });
});
