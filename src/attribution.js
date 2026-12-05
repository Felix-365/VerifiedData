import { codeFromRepo } from "@celo/attribution-tags";
import { declareBuilderCodeExtension } from "@x402/extensions/builder-code";

/**
 * Central ERC-8021 / x402 builder-code attribution configuration (backend).
 *
 * Mirror of web/src/attribution.ts — the same deterministic repo-derived
 * code is used on both sides so the 402 `a` field and any client `s`
 * codes agree. Never hardcode codes in routes or components.
 */

// Public GitHub slug — feeds codeFromRepo(). Changing it changes the code.
export const ATTRIBUTION_REPO = process.env.ATTRIBUTION_REPO || "Felix-365/VerifiedData";

// VerifiedData's own repo-derived attribution code (deterministic).
export const APP_ATTRIBUTION_CODE = codeFromRepo(ATTRIBUTION_REPO);

// Optional extra server-side service codes for the x402 builder-code `s`
// field (comma-separated env X402_BUILDER_SERVICE_CODES, max 5 per the
// extension schema). Empty by default — VerifiedData has no upstream
// service dependencies to attribute.
export function builderServiceCodes() {
  const raw = process.env.X402_BUILDER_SERVICE_CODES;
  if (!raw) return [];
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Declaration for the PaymentRequired `builder-code` extension:
 *   a = VerifiedData app code (this x402 service)
 *   s = optional configured service codes
 * Returns { info, schema } for RouteConfig.extensions["builder-code"].
 */
export function builderCodeDeclaration() {
  return declareBuilderCodeExtension(APP_ATTRIBUTION_CODE, builderServiceCodes());
}
