import { DIAGNOSTIC_META, readMailDiagnostic } from "../../shared/diagnostics.ts";
import { mailFailure } from "../src/diagnose.ts";
import { runWithMailClient } from "../src/mail.ts";
import type { MailClient } from "../src/common.ts";
import { MAX_ENVELOPE_BYTES } from "../../shared/protocol.ts";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import test from "node:test";
import { TOOLS } from "../../shared/tools.ts";
import { handleRequest } from "../api/mcp.ts";

const url = "https://test.example/api/mcp";
const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const publicPem = publicKey.export({ type: "spki", format: "pem" }).toString();
const mailbox = { YAHOO_EMAIL: "test@example.invalid", YAHOO_APP_PASSWORD: "local-test" };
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
  const response = await handleRequest(req, publicPem, unexpectedMail);
  assert.equal(response.status, 401);
  assert.equal(req.bodyUsed, false);
});

test("expired, future-dated, wrong-key, changed-body and wrong-origin signatures are rejected", async () => {
  const body = rpc("tools/list");
  const now = Math.floor(Date.now() / 1000);
  const valid = signed(body);
  const changed = new Request(url, { method: "POST", body: rpc("ping"), headers: valid.headers });
  const wrongKey = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }).toString();
  assert.equal((await handleRequest(valid, wrongKey, unexpectedMail)).status, 401);
  for (const req of [changed, signed(body, { timestamp: now - 150 }), signed(body, { timestamp: now + 150 }),
    signed(body, { signedOrigin: "https://other.example" })]) {
    assert.equal((await handleRequest(req, publicPem, unexpectedMail)).status, 401);
  }
});

test("body limits apply to both declared and actual length", async () => {
  const body = "a".repeat(MAX_ENVELOPE_BYTES + 1);
  const headerCases: Record<string, string>[] = [{}, { "content-length": String(body.length) }];
  for (const headers of headerCases) {
    const response = await handleRequest(signed(body, { headers }), publicPem, unexpectedMail);
    assert.equal(response.status, 413);
  }
});

test("current discovery, protocol stamp, and matching metadata headers", async () => {
  const version = "2026-07-28";
  const params = { _meta: { "io.modelcontextprotocol/protocolVersion": version, "io.modelcontextprotocol/clientCapabilities": {} } };
  const body = rpc("server/discover", params);
  const headers = { "mcp-protocol-version": version, "mcp-method": "server/discover" };
  const response = await handleRequest(signed(body, { headers }), publicPem, unexpectedMail);
  assert.equal(response.status, 200);
  const { result } = await response.json();
  assert.equal(result.resultType, "complete");
  assert.ok(result.supportedVersions.includes(version));
  assert.deepEqual(result.capabilities.tools, {});
  assert.equal(result._meta["io.modelcontextprotocol/serverInfo"].name, "yahoo-mail-assistant");
  const mismatch = await handleRequest(signed(body, { headers: { ...headers, "mcp-method": "tools/call" } }),
    publicPem, unexpectedMail);
  assert.equal(mismatch.status, 400);
  assert.equal((await mismatch.json()).error.code, -32020);
});

test("legacy initialization, notification, and tools/list work without Yahoo credentials", async () => {
  for (const protocolVersion of ["2025-06-18", "2025-11-25"]) {
    const response = await handleRequest(signed(rpc("initialize", { protocolVersion })), publicPem, unexpectedMail);
    assert.equal((await response.json()).result.protocolVersion, protocolVersion);
  }
  const initialized = await handleRequest(signed(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })),
    publicPem, unexpectedMail);
  assert.equal(initialized.status, 202);
  assert.equal(await initialized.text(), "");
  const list = await handleRequest(signed(rpc("tools/list")), publicPem, unexpectedMail);
  assert.deepEqual((await list.json()).result.tools, TOOLS);
});

test("only named, valid tool requests execute; outputs and untrusted errors are separated", async () => {
  const name = TOOLS[0].name;
  const plain = rpc("tools/call", { name, arguments: {} });
  const body = JSON.stringify({ rpc: JSON.parse(plain), mailbox });
  let calls = 0;
  const good = await handleRequest(signed(body), publicPem, async (receivedName, args, env) => {
    calls++;
    assert.equal(receivedName, name);
    assert.deepEqual(args, {});
    assert.deepEqual(env, mailbox);
    return { matched: 2 };
  });
  assert.equal(calls, 1);
  assert.deepEqual(JSON.parse((await good.json()).result.content[0].text), { matched: 2 });
  const bad = await handleRequest(signed(body), publicPem, async () => {
    throw new Error("private infrastructure detail");
  });
  const text = await bad.text();
  assert.equal(JSON.parse(text).result.isError, true);
  assert.doesNotMatch(text, /private infrastructure detail/);
  const topLevelMailbox = JSON.stringify({ ...JSON.parse(plain), mailbox });
  for (const noEnvelope of [plain, topLevelMailbox]) {
    let invoked = false;
    const missing = await handleRequest(signed(noEnvelope), publicPem, async () => { invoked = true; });
    assert.equal((await missing.json()).result.isError, true);
    assert.equal(invoked, false);
  }
  const notification = signed(JSON.stringify({ jsonrpc: "2.0", method: "tools/call", params: { name } }));
  assert.equal((await handleRequest(notification, publicPem, unexpectedMail)).status, 400);
  const unknown = signed(rpc("tools/call", { name: "delete_everything" }));
  assert.equal((await (await handleRequest(unknown, publicPem, unexpectedMail)).json()).error.code, -32602);
});

test("internal connection check uses only the signed envelope and returns no credentials or mail", async () => {
  const body = JSON.stringify({ rpc: JSON.parse(rpc("yahoo/check-connection")), mailbox });
  let calls = 0;
  const connected = await handleRequest(signed(body), publicPem, unexpectedMail, async credentials => {
    calls++;
    assert.deepEqual(credentials, mailbox);
    return { sensitive: "never returned" };
  });
  assert.deepEqual((await connected.json()).result, { connected: true });
  assert.equal(calls, 1);
  const failure = await handleRequest(signed(body), publicPem, unexpectedMail, async () => {
    throw new Error(mailbox.YAHOO_APP_PASSWORD);
  });
  assert.equal(failure.status, 200);
  const text = await failure.text();
  assert.equal(JSON.parse(text).error.code, -32001);
  assert.doesNotMatch(text, /local-test|test@example.invalid/);
  const bad = signed(JSON.stringify({ rpc: JSON.parse(rpc("yahoo/check-connection")), mailbox: {} }));
  const refused = await handleRequest(bad, publicPem, unexpectedMail, unexpectedMail);
  assert.equal(refused.status, 400);
  assert.equal((await refused.json()).error.code, -32602);
});

test("PDF imagery is delivered as an MCP image alongside page metadata", async () => {
  const call = JSON.parse(rpc("tools/call", {name: "read_pdf_attachment", arguments: {
    uid: 2, uidValidity: "1", part: "2", renderPage: true,
  }}));
  const request = signed(JSON.stringify({rpc: call, mailbox}));
  const page = {page: 1, pageCount: 3, text: "", status: "no_text"};
  const image = {mimeType: "image/jpeg", data: "testEncodedJpeg"};
  const response = await handleRequest(request, publicPem, async () => ({...page, pageImage: image}));
  const {content} = (await response.json()).result;
  assert.deepEqual(JSON.parse(content[0].text), page);
  assert.deepEqual(content[1], {type: "image", ...image});
});

test("signed verification and tools/call both expose the safe cause of a declined login", async () => {
  const upstream = Object.assign(new Error(mailbox.YAHOO_APP_PASSWORD), {
    authenticationFailed: true, serverResponseCode: "UNAVAILABLE", responseText: mailbox.YAHOO_EMAIL,
    executedCommand: "LOGIN " + mailbox.YAHOO_APP_PASSWORD,
  });
  const decline = async () => { throw mailFailure(upstream, "connect", true); };
  for (const method of ["yahoo/check-connection","tools/call"]) {
    const request = signed(JSON.stringify({mailbox,rpc:JSON.parse(rpc(method,{name:"search_mail"}))}));
    const response = await handleRequest(request, publicPem, decline, decline);
    const text = await response.text();
    assert.doesNotMatch(text, /local-test|test@example.invalid|password|throttl|connection limit/i);
    const wire = JSON.parse(text);
    const diagnostic = method === "yahoo/check-connection" ? wire.error.data.error : wire.result.structuredContent.error;
    assert.deepEqual(readMailDiagnostic(diagnostic), {code:"provider_unavailable",stage:"connect",operationStarted:false,
      providerSignal:"UNAVAILABLE",cooldownRecommended:true,recovery:"wait"});
  }
});

test("partial write receipts survive modern and legacy framing with distinct rate and command limit evidence", async () => {
  for (const protocol of ["2025-03-26", "2026-07-28"]) {
    for (const signal of ["ETHROTTLE", "LIMIT", "NO_SIGNAL"]) {
      const headers: Record<string,string> = {};
      const params: Record<string,unknown> = {name:"move_mail",arguments:{uidValidity:"12",uids:[3,4],destination:"Archive"}};
      if (protocol === "2026-07-28") {
        Object.assign(headers,{"mcp-protocol-version":protocol,"mcp-method":"tools/call","mcp-name":"move_mail"});
        params._meta = {"io.modelcontextprotocol/protocolVersion":protocol};
      }
      let moves = 0;
      const client = {
        capabilities:new Map([["MOVE",true]]),
        async mailboxOpen() { return {uidValidity:12n}; },
        async search() { return [3,4]; },
        async list() { return [{path:"Archive",flags:new Set()}]; },
        async messageMove() {
          moves++;
          if (signal === "NO_SIGNAL") return {uidMap:new Map([[3,8]])};
          throw Object.assign(new Error(mailbox.YAHOO_APP_PASSWORD),
            signal === "LIMIT" ? {serverResponseCode:"LIMIT"} : {code:signal});
        },
      } as unknown as MailClient;
      const request = signed(JSON.stringify({rpc:JSON.parse(rpc("tools/call",params)),mailbox}),{headers});
      const response = await handleRequest(request,publicPem,(name,args,env)=>runWithMailClient(client,name,args,env));
      const text = await response.text();
      assert.doesNotMatch(text, /local-test|test@example.invalid/);
      const {result} = JSON.parse(text);
      assert.equal(moves,1);
      assert.equal(result.isError,undefined);
      assert.deepEqual(JSON.parse(result.content[0].text).unconfirmed,signal === "NO_SIGNAL" ? [4] : [3,4]);
      const diagnostic = readMailDiagnostic(result._meta[DIAGNOSTIC_META]);
      assert.deepEqual(diagnostic,{stage:"operation",operationStarted:true,recovery:"verify_before_retry",
        code:signal === "LIMIT" ? "command_limit" : signal === "ETHROTTLE" ? "rate_limited" : "mutation_unconfirmed",
        providerSignal:signal === "NO_SIGNAL" ? null : signal,cooldownRecommended:signal === "ETHROTTLE"});
      if (protocol === "2026-07-28") assert.ok(result._meta["io.modelcontextprotocol/serverInfo"]);
    }
  }
});

test("batch PDF image blocks follow metadata order and never appear twice in the response", async () => {
  const call = JSON.parse(rpc("tools/call", {name:"read_pdf_attachment",arguments:{}}));
  const page = (n:number, render=true) => ({
    page:n,text:"",...(render ? {pageImage:{mimeType:"image/jpeg",data:"image" + n}} : {}),
  });
  const pages = [page(3),page(4)];
  const response = await handleRequest(signed(JSON.stringify({rpc:call,mailbox})),publicPem,async () => ({pages}));
  const {result} = await response.json();
  const [metadata,...images] = result.content;
  assert.deepEqual(JSON.parse(metadata.text), {pages:[page(3,false),page(4,false)]});
  assert.deepEqual(images,pages.map(p=>({type:"image",...p.pageImage})));
  const bad = await handleRequest(signed(JSON.stringify({rpc:call,mailbox})),publicPem,async () => ({
    pages:[{page:2,pageImage:{data:mailbox.YAHOO_APP_PASSWORD}}]
  }));
  const text = await bad.text();
  assert.doesNotMatch(text,/local-test/);
  assert.equal(JSON.parse(text).result.structuredContent.error.stage,"processing");
});

test("delayed signed calls cannot start Yahoo operations beyond the mailbox reservation", async () => {
  let opened = 0;
  const attempt = async () => { opened++; return {}; };
  for (const method of ["tools/call","yahoo/check-connection"]) {
    const body = JSON.stringify({rpc:JSON.parse(rpc(method,{name:"draft_email",arguments:{}})),mailbox,leaseUntil:Date.now()+50_000});
    const response = await handleRequest(signed(body),publicPem,attempt,attempt);
    assert.equal(response.status,409);
    assert.equal((await response.json()).error.data.reason,"lease_too_short");
  }
  assert.equal(opened,0);
});
