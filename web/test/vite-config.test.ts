// @vitest-environment node
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

// Importing vite.config.ts pulls in vite/esbuild which cannot run under the
// jsdom test environment, so assert on the source text instead.
const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, "..", "vite.config.ts"), "utf8");

// The dev server MUST stay on :5173 — the backend pins SIWE_DOMAIN/SIWE_URI
// to localhost:5173, and Vite derives the SIWE message domain from
// window.location. If Vite silently moves to another port, login breaks.
describe("vite dev server config", () => {
  it("binds port 5173 with strictPort so it fails instead of drifting", () => {
    expect(source).toMatch(/port:\s*5173/);
    expect(source).toMatch(/strictPort:\s*true/);
  });
});
