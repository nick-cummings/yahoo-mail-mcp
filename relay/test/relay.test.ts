import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import test from "node:test";
import { TOOLS } from "../../shared/tools.ts";
import { handleRequest } from "../api/mcp.ts";

const url = "https://test.example/api/mcp";
const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const publicPem = publicKey.export({ type: "spki", format: "pem" }).toString();
const environment = { YAHOO_EMAIL: "test@example.invalid", YAHOO_APP_PASSWORD: "local-test" };
const unexpectedMail = async (): Promise<never> => { throw new Error("Unexpected mail access"); };

function signed(body: string, options: { signedOrigin?: string; timestamp?: number; headers?: Record<string, string> } = {}) {
  const timestamp = String(options.timestamp ?? Math.floor(Date.now() / 1000));
  const origin = options.signedOrigin ?? new URL(url).origin;
  const signature = sign(null, Buffer.from(`yahoo-relay-v1\n${origin}\n${timestamp}\n${body}`), privateKey);
  return new Request(url, { method: "POST", body, headers: {
    "content-type": "application/json", "x-site-time": timestamp,
    "x-site-signature": signature.toString("base64url"), ...options.headers,
  } });
}

function rpc(method: string, params: Record<string, unknown> = {}) {
  return JSON.stringify({ jsonrpc: "2.0", id: 1, method, params });
}

test("unsigned discovery is rejected before the body is consumed", async () => {
  const req = new Request(url, { method: "POST", body: rpc("tools/list") });
  const response = await handleRequest(req, publicPem, environment, unexpectedMail);
  assert.equal(response.status, 401);
  assert.equal(req.bodyUsed, false);
});

test("expired, future-dated, wrong-key, changed-body and wrong-origin signatures are rejected", async () => {
  const body = rpc("tools/list");
  const now = Math.floor(Date.now() / 1000);
  const valid = signed(body);
  const changed = new Request(url, { method: "POST", body: rpc("ping"), headers: valid.headers });
  const wrongKey = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }).toString();
  assert.equal((await handleRequest(valid, wrongKey, environment, unexpectedMail)).status, 401);
  for (const req of [changed, signed(body, { timestamp: now - 150 }), signed(body, { timestamp: now + 150 }),
    signed(body, { signedOrigin: "https://other.example" })]) {
    assert.equal((await handleRequest(req, publicPem, environment, unexpectedMail)).status, 401);
  }
});

test("body limits apply to both declared and actual length", async () => {
  const body = "a".repeat(32 * 1024 + 1);
  const headerCases: Record<string, string>[] = [{}, { "content-length": String(body.length) }];
  for (const headers of headerCases) {
    const response = await handleRequest(signed(body, { headers }), publicPem, environment, unexpectedMail);
    assert.equal(response.status, 413);
  }
});

test("current discovery, protocol stamp, and matching metadata headers", async () => {
  const version = "2026-07-28";
  const params = { _meta: { "io.modelcontextprotocol/protocolVersion": version, "io.modelcontextprotocol/clientCapabilities": {} } };
  const body = rpc("server/discover", params);
  const headers = { "mcp-protocol-version": version, "mcp-method": "server/discover" };
  const response = await handleRequest(signed(body, { headers }), publicPem, {}, unexpectedMail);
  assert.equal(response.status, 200);
  const { result } = await response.json();
  assert.equal(result.resultType, "complete");
  assert.ok(result.supportedVersions.includes(version));
  assert.deepEqual(result.capabilities.tools, {});
  assert.equal(result._meta["io.modelcontextprotocol/serverInfo"].name, "yahoo-mail-cleanup");
  const mismatch = await handleRequest(signed(body, { headers: { ...headers, "mcp-method": "tools/call" } }),
    publicPem, environment, unexpectedMail);
  assert.equal(mismatch.status, 400);
  assert.equal((await mismatch.json()).error.code, -32020);
});

test("legacy initialization, notification, and tools/list work without Yahoo credentials", async () => {
  for (const protocolVersion of ["2025-06-18", "2025-11-25"]) {
    const response = await handleRequest(signed(rpc("initialize", { protocolVersion })), publicPem, {}, unexpectedMail);
    assert.equal((await response.json()).result.protocolVersion, protocolVersion);
  }
  const initialized = await handleRequest(signed(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })),
    publicPem, {}, unexpectedMail);
  assert.equal(initialized.status, 202);
  assert.equal(await initialized.text(), "");
  const list = await handleRequest(signed(rpc("tools/list")), publicPem, {}, unexpectedMail);
  assert.deepEqual((await list.json()).result.tools, TOOLS);
});

test("only named, valid tool requests execute; outputs and untrusted errors are separated", async () => {
  const name = TOOLS[0].name;
  const body = rpc("tools/call", { name, arguments: {} });
  let calls = 0;
  const good = await handleRequest(signed(body), publicPem, environment, async (receivedName, args, env) => {
    calls++;
    assert.equal(receivedName, name);
    assert.deepEqual(args, {});
    assert.deepEqual(env, environment);
    return { matched: 2 };
  });
  assert.equal(calls, 1);
  assert.deepEqual(JSON.parse((await good.json()).result.content[0].text), { matched: 2 });
  const bad = await handleRequest(signed(body), publicPem, environment, async () => {
    throw new Error("private infrastructure detail");
  });
  const text = await bad.text();
  assert.equal(JSON.parse(text).result.isError, true);
  assert.doesNotMatch(text, /private infrastructure detail/);
  const missing = await handleRequest(signed(body), publicPem, {}, unexpectedMail);
  assert.equal((await missing.json()).result.isError, true);
  const notification = signed(JSON.stringify({ jsonrpc: "2.0", method: "tools/call", params: { name } }));
  assert.equal((await handleRequest(notification, publicPem, environment, unexpectedMail)).status, 400);
  const unknown = signed(rpc("tools/call", { name: "delete_everything" }));
  assert.equal((await (await handleRequest(unknown, publicPem, environment, unexpectedMail)).json()).error.code, -32602);
});
