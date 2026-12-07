import assert from "node:assert/strict";
import { build } from "esbuild";

// Bundle local TypeScript. Keep npm packages visible to Vercel's file tracer
// so IMAP, charset tables and other runtime assets retain their installed layout.
await build({
  entryPoints: ["relay/api/mcp.ts"],
  outfile: "dist/relay/mcp.mjs",
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node24",
  packages: "external",
});

// Exercise the exact production import and handler before publishing the function.
const { default: relay } = await import("../api/mcp.mjs");
const request = new Request("https://relay.example/api/mcp", { method: "POST" });
const response = await relay.fetch(request);
assert.equal(response.status, 401, "The built relay must reject unsigned requests");
