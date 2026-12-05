import { codeFromRepo } from "@celo/attribution-tags";

/**
 * Central ERC-8021 attribution configuration for VerifiedData.
 *
 * Every transaction VerifiedData submits directly to Celo carries these
 * codes via @celo/attribution-tags `withAttribution`. Codes are NEVER
 * hardcoded in components — this module is the single source of truth.
 *
 * The VerifiedData code is derived deterministically from the public
 * repository slug (never hand-edited). Additional officially issued codes
 * (e.g. the Loops hackathon code) are appended as extra codes; both are
 * encoded into the ERC-8021 suffix when present.
 */

// Public GitHub slug — feeds codeFromRepo(). Changing it changes the code.
export const ATTRIBUTION_REPO = "Felix-365/VerifiedData";

// VerifiedData's own repo-derived attribution code (deterministic).
export const VERIFIEDDATA_ATTRIBUTION_CODE = codeFromRepo(ATTRIBUTION_REPO);

/**
 * Parse a comma-separated code list (env-style). Trims, drops empties and
 * duplicates while preserving order. Exported for tests.
 */
export function parseAttributionCodes(raw: string | null | undefined): string[] {
  if (!raw) return [];
  const seen = new Set<string>();
  const codes: string[] = [];
  for (const part of raw.split(",")) {
    const code = part.trim();
    if (code && !seen.has(code)) {
      seen.add(code);
      codes.push(code);
    }
  }
  return codes;
}

// Extra codes configured at build time via VITE_ATTRIBUTION_CODES
// (comma-separated). Empty by default — VerifiedData's own code is the only
// attribution code applied unless an officially issued code (e.g. a future
// Loops-issued VerifiedData code) is configured here.
export const EXTRA_ATTRIBUTION_CODES: readonly string[] = parseAttributionCodes(
  (import.meta.env.VITE_ATTRIBUTION_CODES as string | undefined) ?? undefined
);

/**
 * All codes applied to VerifiedData-submitted transactions, in order:
 * [VerifiedData repo code, ...configured extras]. Passed as an array to
 * withAttribution()/toDataSuffix() — the SDK encodes multi-code suffixes.
 */
export const ATTRIBUTION_CODES: readonly string[] = [
  VERIFIEDDATA_ATTRIBUTION_CODE,
  ...EXTRA_ATTRIBUTION_CODES,
];
