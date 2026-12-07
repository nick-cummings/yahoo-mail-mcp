import assert from "node:assert/strict";
import { cp, mkdir, readFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
import { build } from "esbuild";

const output = "dist/relay";
await rm(output, { recursive: true, force: true });
await build({
  entryPoints: ["relay/api/mcp.ts"],
  outfile: join(output, "mcp.mjs"),
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node24",
  packages: "external",
});

// The Vercel entry point re-exports a generated bundle. Copy its runtime
// dependencies as installed, including package export maps and charset tables.
// Lockfile paths preserve npm's resolution order for nested package versions.
const lock = JSON.parse(await readFile("package-lock.json", "utf8"));
for (const [path, pkg] of Object.entries(lock.packages)) {
  if (!path || pkg.dev || !existsSync(path)) continue;
  const destination = join(output, path);
  await mkdir(dirname(destination), { recursive: true });
  await cp(path, destination, {
    recursive: true,
    filter: file => file !== join(path, "node_modules"),
  });
}

const runtime = createRequire(new URL("../dist/relay/mcp.mjs", import.meta.url));
for (const name of ["imapflow", "html-to-text", "nodemailer/lib/mail-composer/index.js"]) {
  assert.ok(runtime.resolve(name).includes("/dist/relay/node_modules/"), "Missing packaged dependency: " + name);
}
const { default: relay } = await import("../api/mcp.mjs");
const response = await relay.fetch(new Request("https://relay.example/api/mcp", { method: "POST" }));
assert.equal(response.status, 401, "The built relay must reject unsigned requests");
