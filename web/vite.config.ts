import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// All API calls are same-origin: in dev the Vite proxy forwards to the
// Express backend so the HttpOnly SIWE cookie works without CORS.
const apiTarget = process.env.VD_API_TARGET || "http://localhost:4100";
const proxied = ["/auth", "/agents", "/payments", "/usage", "/v1", "/catalogue", "/health", "/agent.json"];

export default defineConfig({
  // SPA is served under /app so page routes never collide with the
  // same-origin JSON API (/payments, /usage, /agents, ...).
  base: "/app/",
  plugins: [react()],
  server: {
    port: 5173,
    // Fail loudly if 5173 is taken — silently drifting to another port breaks
    // SIWE login because the backend pins SIWE_DOMAIN/SIWE_URI to :5173.
    strictPort: true,
    proxy: Object.fromEntries(
      proxied.map((p) => [
        p,
        { target: apiTarget, changeOrigin: false },
      ])
    ),
  },
  test: {
    environment: "jsdom",
    globals: true,
  },
});
