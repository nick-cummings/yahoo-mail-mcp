import assert from "node:assert/strict";
import { cp, mkdir, readFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
import { build } from "esbuild";
import { once } from "node:events";
import { Worker } from "node:worker_threads";
import { pdf } from "../relay/test/fixtures/pdf.ts";

const output = "build/relay";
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

await cp("relay/src/pdf-worker.mjs", join(output, "pdf-worker.mjs"));

const runtime = createRequire(new URL("../build/relay/mcp.mjs", import.meta.url));
for (const name of ["imapflow", "libqp", "html-to-text", "pdfjs-dist/package.json", "@napi-rs/canvas", "nodemailer/lib/mail-composer/index.js"]) {
  assert.ok(runtime.resolve(name).includes("/build/relay/node_modules/"), "Missing packaged dependency: " + name);
}
const { default: relay } = await import("../api/mcp.mjs");
const response = await relay.fetch(new Request("https://relay.example/api/mcp", { method: "POST" }));
assert.equal(response.status, 401, "The built relay must reject unsigned requests");

// A missing worker or PDF.js runtime asset only shows up on actual extraction.
const sample = pdf([
  "BT /F1 12 Tf 40 750 Td (Packaged PDF reader) Tj ET",
  "BT /F1 12 Tf 40 750 Td (Second page) Tj ET",
]);
const worker = new Worker(new URL("../build/relay/pdf-worker.mjs", import.meta.url), {
  workerData: { bytes: sample, page: 1, pageLimit: 2, renderPage: true, offset: 0, maxCharacters: 200, maxPages: 250, maxPageCharacters: 200000 },
  env: {}, execArgv: [],
});
try {
  const [reply] = await once(worker, "message", { signal: AbortSignal.timeout(15000) });
  assert.deepEqual(reply.result?.pages?.map(page => [page.page, page.text]), [[1, "Packaged PDF reader"], [2, "Second page"]]);
  for (const page of reply.result.pages) {
    assert.equal(page.pageImage?.mimeType, "image/jpeg", "Deployment must render PDF pages");
    assert.deepEqual(Buffer.from(page.pageImage.data, "base64").subarray(0, 3), Buffer.from([0xff, 0xd8, 0xff]));
  }
  assert.equal(reply.result.nextPage, null);
} finally {
  await worker.terminate();
}
