import { Readable } from "node:stream";
import { pdf } from "../relay/test/fixtures/pdf.ts";
import { TOOLS } from "../shared/tools.ts";
import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { testDatabase } from "./test-fixture.ts";
import { INITIAL_COOLDOWN_MS, LEASE_MS, LOGIN_INTERVAL_MS } from "./mailbox-gate.ts";
import { mailFailure } from "../relay/src/diagnose.ts";
import test from "node:test";
import { runWithMailClient } from "../relay/src/mail.ts";
import type { MailClient } from "../relay/src/common.ts";
import { serve } from "./worker.ts";
import { handleRequest } from "../relay/api/mcp.ts";

const keys = generateKeyPairSync("ed25519");
const publicPem = keys.publicKey.export({ type:"spki", format:"pem" }).toString();
const signingKey = keys.privateKey.export({type:"pkcs8",format:"der"}).toString("base64");
function fixture() {
  const {DB,sql} = testDatabase();
  let time = Date.UTC(2026,0,2);
  return {
    DB,sql, now:() => time, advance:(ms = LOGIN_INTERVAL_MS) => { time += ms; },
    RELAY_ORIGIN:"https://test.vercel.app", RELAY_SIGNING_KEY:signingKey,
    MAILBOX_ENCRYPTION_KEY:randomBytes(32).toString("base64"),
  };
}
const call = (method:string, userId="", name="search_mail",args:Record<string,unknown>={limit:1}) => new Request("https://site.example/mcp",{
  method:"POST",headers: userId ? {"oai-authenticated-user-id":userId} : {},
  body:JSON.stringify({jsonrpc:"2.0",id:3,method,params:{name,arguments:args}}),
});
const connect = (path:string,origin="https://site.example",userId="owner",email="owner@example.invalid",password="fake-test-password")=>new Request("https://site.example"+path,{
  method:"POST", headers:{origin,"oai-authenticated-user-id":userId},
  body:new URLSearchParams({email,password}),
});
const send:typeof fetch=async(input,init)=>handleRequest(new Request(input,init),publicPem,
  async(name,args)=>({name,args}),async()=>{});

test("discovery works before mailbox configuration, but mail calls require verified identity",async()=>{
  const res=await serve(call("tools/list"),{});
  const data=await res.json() as {result:{tools:{name:string}[]}};
  assert.deepEqual(data.result.tools.map(tool => tool.name), ["connection_status", "resume_search", ...TOOLS.map(tool => tool.name)]);
  assert.equal((await serve(call("tools/call"),fixture(),send)).status,401);
});
test("first-use directs the signed-in account to private setup",async()=>{
  const res=await serve(call("tools/call","owner"),fixture(),send);
  assert.match(await res.text(),/private setup page/);
});
test("setup verifies credentials, persists per account, permits a signed search and disconnects",async()=>{
  const env=fixture();
  assert.equal((await serve(connect("/connect","https://different.example"),env,send,env.now)).status,403);
  assert.equal((await serve(connect("/connect"),env,send,env.now)).status,200);
  env.advance();
  const res=await serve(call("tools/call","owner"),env,send,env.now);
  const data=await res.json() as {result:{content:{text:string}[]}};
  assert.deepEqual(JSON.parse(data.result.content[0].text),{name:"search_mail",args:{limit:1}});
  const other=await serve(call("tools/call","another-owner"),env,send,env.now);
  assert.match(await other.text(),/private setup page/);
  const status=await serve(call("tools/call","owner","connection_status"),env,send,env.now);
  const result=await status.json() as {result:{content:{text:string}[]}};
  assert.equal(JSON.parse(result.result.content[0].text).relayReady,true);
  assert.equal((await serve(connect("/disconnect"),env,send,env.now)).status,200);
  assert.match(await (await serve(call("tools/call","owner"),env,send,env.now)).text(),/private setup page/);
});
test("an invalid Yahoo login never creates a mailbox connection",async()=>{
  const env=fixture();
  const refuse:typeof fetch=(input,init)=>handleRequest(new Request(input,init),publicPem,
    async()=>{}, async()=>{ throw mailFailure({authenticationFailed:true}, "connect", true); });
  const response=await serve(connect("/connect"),env,refuse,env.now);
  assert.equal(response.status,422);
  assert.doesNotMatch(await response.text(),/fake-test-password/);
  assert.match(await (await serve(call("tools/call","owner"),env,send,env.now)).text(),/private setup page/);
});

test("deployment probe exercises the signed relay without an account or Yahoo login",async()=>{
  const res=await serve(new Request("https://site.example/health"),fixture(),send);
  assert.equal(res.status,200);
  assert.deepEqual(await res.json(),{relayReady:true,tools:["connection_status", "resume_search", ...TOOLS.map(tool => tool.name)]});
});

test("deployment probe detects a relay still serving the previous catalog", async () => {
  const oldRelay: typeof fetch = async () => Response.json({result:{tools:[{name:"search_mail"}]}});
  const result = await serve(new Request("https://site.example/health"), fixture(), oldRelay);
  assert.equal(result.status, 503);
  assert.equal((await result.json()).stage, "tool-catalog-mismatch");
});

test("owner's bulk read crosses the signed Site and relay and selects the specified folder read-only", async () => {
  const env = fixture();
  await serve(connect("/connect"), env, send, env.now);
  env.advance();
  const html = Buffer.from("<table><tr><td>Total</td><td>$12</td></tr></table>");
  const client = {
    async mailboxOpen(path: string, options: unknown) {
      assert.equal(path, "Receipts");
      assert.deepEqual(options, {readOnly: true});
      return { uidValidity: 74n };
    },
    async fetchAll(uids: number[]) {
      assert.deepEqual(uids, [101, 202]);
      return [{uid: 101, flags: new Set(), envelope: {subject: "Receipt"}, bodyStructure: {
        type: "multipart/alternative", childNodes: [{ type: "text/plain", part: "1" }, { type: "text/html", part: "2", size: html.length, encoding:"7bit" }],
      }}];
    },
    async fetchOne(uid:number,query:{bodyParts:(string|{key:string,start:number,maxLength:number})[]},options:{uid:boolean}) {
      assert.equal(Number(uid),101);
      assert.equal(options.uid,true);
      const section = query.bodyParts[0];
      assert.equal(typeof section === "string" ? section : section.key, "2");
      const start = typeof section === "string" ? 0 : section.start;
      const limit = typeof section === "string" ? html.length : section.maxLength;
      return {uid:101, bodyParts:new Map([["2",html.subarray(start,start+limit)]]),partialOrigins:new Map([["2",start]])};
    },
  } as unknown as MailClient;
  const relay: typeof fetch = (input, init) => handleRequest(new Request(input, init), publicPem,
    (name, args, credentials) => runWithMailClient(client, name, args, credentials));
  const request = new Request("https://site.example/mcp", {
    method: "POST", headers: {"oai-authenticated-user-id": "owner"},
    body: JSON.stringify({jsonrpc: "2.0", id: 4, method: "tools/call", params: {
      name: "bulk_read_mail", arguments: {folder: "Receipts", uidValidity: "74", uids: [101, 202], bodyFormat: "html"},
    }}),
  });
  const response = await serve(request, env, relay, env.now);
  const rpc = await response.json();
  assert.equal(rpc.result.isError, undefined);
  const result = JSON.parse(rpc.result.content[0].text);
  assert.equal(result.messages[0].subject, "Receipt");
  assert.equal(result.messages[0].bodyFormat, "html");
  assert.equal(result.messages[0].body, "Total | $12");
  assert.equal(result.messages[0].sourceStatus,"complete");
  assert.equal(result.messages[0].htmlSourceParts[0].receivedEncodedBytes,html.length);
  assert.deepEqual(result.missingUids, [202]);
});

test("both published read schemas expose the same optional bodyFormat selector", async () => {
  const data = await (await serve(call("tools/list"), {})).json();
  for (const name of ["read_mail", "bulk_read_mail"]) {
    const schema = data.result.tools.find((tool: {name: string}) => tool.name === name).inputSchema;
    assert.deepEqual(schema.properties.bodyFormat.enum, ["auto", "plain", "html"]);
    assert.equal(schema.properties.bodyFormat.default, "auto");
    assert.ok(!schema.required.includes("bodyFormat"));
  }
});

test("search both folders, read the matching message, and extract its attached bill through signed MCP calls", async () => {
  const env = fixture();
  assert.equal((await serve(connect("/connect"), env, send, env.now)).status, 200);
  const bytes = pdf(["BT /F1 12 Tf 40 750 Td (Minimum due: $47.50) Tj 0 -18 Td (Pay by: December 17) Tj ET"]);
  const structure = { type: "multipart/mixed", childNodes: [
    { part: "1", type: "text/plain" },
    { part: "2", type: "application/pdf", disposition: "attachment", dispositionParameters: { filename: "bill.pdf" } },
  ] };
  // Both folders contain UID 17. Only the Bills copy has the matching subject and attachment.
  let selected = "";
  const downloads: string[] = [];
  const client = {
    async list() { return ["Bills", "INBOX"].map(path => ({ path, flags: new Set() })); },
    async mailboxOpen(path: string, opts: object) {
      assert.ok(path === "INBOX" || path === "Bills");
      assert.deepEqual(opts, { readOnly: true });
      selected = path;
      return { uidValidity: path === "Bills" ? 83n : 7n, exists: 1, uidNext: 18 };
    },
    async search(criteria: object) {
      assert.deepEqual(criteria, { uid: "17:17", subject: "Bill" });
      return selected === "Bills" ? [17] : [];
    },
    async fetchOne(index: number, fields: {bodyStructure?: boolean}) {
      if (!fields.bodyStructure) { assert.equal(index, 1); return { uid: 17 }; }
      assert.equal(selected, "Bills");
      assert.equal(index, 17);
      return { uid: 17, bodyStructure: structure };
    },
    async fetchAll(uids: number[]) {
      assert.deepEqual(uids, [17]);
      assert.equal(selected, "Bills");
      return [{ uid: 17, envelope: {subject: "Bill available"}, flags: new Set(), bodyStructure: structure }];
    },
    async download(uid: string, part: string) {
      assert.equal(uid, "17");
      assert.equal(selected, "Bills");
      downloads.push(part);
      assert.ok(part === "1" || part === "2");
      return { content: Readable.from([part === "1" ? "See attached bill." : bytes]) };
    },
  } as unknown as MailClient;

  const relay: typeof fetch = (input, init) => handleRequest(new Request(input, init), publicPem,
    (name, args, credentials) => runWithMailClient(client, name, args, credentials));
  async function invoke(name: string, args: Record<string, unknown>) {
    const request = new Request("https://site.example/mcp", {
      method: "POST", headers: {"oai-authenticated-user-id": "owner"},
      body: JSON.stringify({jsonrpc:"2.0", id:5, method:"tools/call", params:{name, arguments:args}}),
    });
    env.advance();
    const rpc = await (await serve(request, env, relay, env.now)).json();
    assert.equal(rpc.result.isError, undefined, rpc.result.content[0].text);
    return JSON.parse(rpc.result.content[0].text);
  }
  const search = await invoke("search_mail_folders", { folders: ["INBOX", "Bills"], subject: "Bill" });
  assert.equal(search.complete, true);
  assert.equal(search.messages.length, 1);
  const { folder, uid, uidValidity } = search.messages[0];
  assert.deepEqual({ folder, uid, uidValidity }, { folder: "Bills", uid: 17, uidValidity: "83" });
  const read = await invoke("read_mail", { folder, uid, uidValidity });
  assert.equal(read.messages[0].body, "See attached bill.");
  const attachment = read.messages[0].attachments[0];
  assert.equal(attachment.name, "bill.pdf");
  assert.deepEqual(downloads, ["1"]);
  const bill = await invoke("read_pdf_attachment", { folder: read.folder, uidValidity: read.uidValidity,
    uid: read.messages[0].uid, part: attachment.part });
  assert.equal(bill.status, "text");
  assert.match(bill.text, /Minimum due:\s*\$47\.50/);
  assert.match(bill.text, /Pay by:\s*December 17/);
  assert.deepEqual(downloads, ["1", "2"]);
});

type TestEnv = ReturnType<typeof fixture>;
type Args = Record<string, unknown>;

function relayWith(execute: NonNullable<Parameters<typeof handleRequest>[2]>,
  verify: NonNullable<Parameters<typeof handleRequest>[3]> = async () => {}): typeof fetch {
  return (input, init) => handleRequest(new Request(input, init), publicPem, execute, verify);
}

async function runTool(env: TestEnv, relay: typeof fetch, name: string, args: Args = {}, owner = "owner") {
  const res = await serve(call("tools/call", owner, name, args), env, relay, env.now);
  assert.equal(res.status, 200);
  const rpc = await res.json();
  assert.equal(rpc.id, 3);
  assert.ok(rpc.result, JSON.stringify(rpc));
  return rpc.result;
}

async function configure(env: TestEnv, owner = "owner") {
  const res = await serve(connect("/connect", undefined, owner), env, send, env.now);
  assert.equal(res.status, 200);
  env.advance();
}

test("a throttled search resumes the same saved filters and cursor after cooldown, using one read-only probe", async () => {
  const env = fixture();
  await configure(env);
  const search = "search_mail_folders";
  const args = { folders: ["Receipts", "INBOX"], subject: "Synthetic private subject", limit: 4 };
  const cursor = "synthetic-opaque-cursor";
  const seen: Array<[string, Args]> = [];
  const relay = relayWith(async (name, input) => {
    seen.push([name, input]);
    if (seen.length === 1) return { messages: [], nextCursor: cursor };
    if (seen.length === 2) throw mailFailure({ code: "ETHROTTLE", reason: "Synthetic private reply" }, "connect", true);
    return { messages: [], nextCursor: null };
  }, async () => { throw Error("Passive status must never verify the mailbox login"); });

  const page = await runTool(env, relay, search, args);
  const id = JSON.parse(page.content[0].text).resumeId;
  assert.match(id, /^[a-f0-9-]{36}$/);
  const stored = JSON.stringify(env.sql.prepare("SELECT * FROM search_checkpoint").all());
  assert.ok(!stored.includes(args.subject));
  assert.ok(!stored.includes(cursor));
  env.advance();
  const failed = await runTool(env, relay, "resume_search", { resumeId: id });
  const failure = failed.structuredContent.error;
  assert.equal(failure.code, "rate_limited");
  assert.equal(failure.stage, "connect");
  assert.equal(failure.operationStarted, false);
  assert.equal(failed.structuredContent.resumeId, id);
  const retry = new Date(env.now() + INITIAL_COOLDOWN_MS).toISOString();
  assert.equal(failed.structuredContent.retryAt, retry);
  assert.doesNotMatch(JSON.stringify(failed), /Synthetic private reply/);

  const paused = await runTool(env, relay, "resume_search", { resumeId: id });
  assert.equal(paused.structuredContent.error.code, "COOLDOWN");
  const status = JSON.parse((await runTool(env, relay, "connection_status")).content[0].text);
  assert.equal(status.yahoo.state, "cooldown");
  assert.equal(status.yahoo.cooldownUntil, retry);
  assert.equal(status.yahoo.lastFailure.providerSignal, "ETHROTTLE");
  assert.equal(status.latestSearch.resumeId, id);
  assert.equal(status.retrySource, "assistant_policy");
  assert.equal(seen.length, 2);

  env.advance(INITIAL_COOLDOWN_MS);
  assert.equal((await runTool(env, relay, "move_to_trash", { uids: [1] })).structuredContent.error.code, "READ_PROBE_REQUIRED");
  const result = await runTool(env, relay, "resume_search");
  assert.equal(result.isError, undefined);
  assert.equal(JSON.parse(result.content[0].text).nextCursor, null);
  assert.deepEqual(seen, [[search, args], [search, {...args, cursor}], [search, {...args, cursor}]]);
  const recovered = JSON.parse((await runTool(env, relay, "connection_status")).content[0].text);
  assert.equal(recovered.yahoo.cooldownUntil, null);
  assert.equal(recovered.yahoo.lastSuccessAt, new Date(env.now()).toISOString());
  assert.equal(recovered.latestSearch, null);
});

test("owners sharing one mailbox cannot see or replay each other's saved search", async () => {
  const env = fixture();
  await configure(env);
  await configure(env, "other");
  const args = { folder: "Receipts", from: "billing@example.invalid", limit: 1 };
  const seen: Args[] = [];
  const relay = relayWith(async (_name, input) => {
    seen.push(input);
    return seen.length === 1 ? { messages: [], nextBeforeUid: 42 } : { messages: [], nextBeforeUid: null };
  });
  const page = JSON.parse((await runTool(env, relay, "search_mail", args)).content[0].text);
  assert.ok(page.resumeId);
  env.advance();
  const other = JSON.parse((await runTool(env, relay, "connection_status", {}, "other")).content[0].text);
  assert.equal(other.latestSearch, null);
  for (const input of [{resumeId: page.resumeId}, {}]) {
    const result = await runTool(env, relay, "resume_search", input, "other");
    assert.equal(result.structuredContent.error.code, "CHECKPOINT_UNAVAILABLE");
  }
  assert.equal(seen.length, 1);
  assert.equal((await runTool(env, relay, "resume_search", { resumeId: page.resumeId })).isError, undefined);
  assert.deepEqual(seen, [args, {...args, beforeUid: 42}]);
  env.advance();
  const repeated = await runTool(env, relay, "resume_search", { resumeId: page.resumeId });
  assert.equal(repeated.structuredContent.error.code, "CHECKPOINT_UNAVAILABLE");
  assert.equal(seen.length, 2);
});

test("concurrent calls and setup across owners share one mailbox lease while status stays passive", async () => {
  const env = fixture();
  await configure(env);
  await configure(env, "other");
  let signal!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { signal = resolve; });
  const blocked = new Promise<void>(resolve => { release = resolve; });
  let reads = 0, verifications = 0;
  const relay = relayWith(async () => { reads++; signal(); await blocked; return { folders: [] }; },
    async () => { verifications++; });
  const first = runTool(env, relay, "list_folders");
  await started;
  try {
    const [competitor, status, setup] = await Promise.all([
      runTool(env, relay, "list_folders", {}, "other"),
      runTool(env, relay, "connection_status"),
      serve(connect("/connect", undefined, "owner"), env, relay, env.now),
    ]);
    assert.equal(competitor.structuredContent.error.code, "SESSION_IN_USE");
    assert.equal(competitor.structuredContent.error.operationStarted, false);
    assert.equal(JSON.parse(status.content[0].text).yahoo.activeSession, true);
    assert.equal(setup.status, 503);
    assert.equal(reads, 1);
    assert.equal(verifications, 0);
  } finally { release(); }
  assert.equal((await first).isError, undefined);
  const paced = await runTool(env, relay, "list_folders");
  assert.equal(paced.structuredContent.error.code, "LOGIN_PACED");
  assert.equal(reads, 1);
});

test("a lost relay response leaves an uncertain write pending and never checkpoints or replays it", async () => {
  const env = fixture();
  await configure(env);
  let writes = 0;
  const delivered = relayWith(async () => { writes++; return { moved: [17] }; });
  const loseReply: typeof fetch = async (input, init) => {
    const res = await delivered(input, init);
    assert.equal(res.status, 200);
    throw new Error("Response lost after operation");
  };
  const mutation = { folder: "INBOX", uidValidity: "83", uids: [17] };
  const result = await runTool(env, loseReply, "move_to_trash", mutation);
  assert.equal(result.structuredContent.error.code, "relay_outcome_unknown");
  assert.equal(result.structuredContent.error.operationStarted, null);
  assert.equal(result.structuredContent.error.recovery, "verify_before_retry");
  assert.equal(result.structuredContent.resumeId, undefined);
  const status = JSON.parse((await runTool(env, send, "connection_status")).content[0].text);
  assert.equal(status.yahoo.activeSession, true);
  assert.equal(status.latestSearch, null);
  assert.equal(status.yahoo.lastFailure.operationStarted, null);
  const again = await runTool(env, loseReply, "move_to_trash", mutation);
  assert.equal(again.structuredContent.error.code, "SESSION_IN_USE");
  env.advance(LEASE_MS);
  const resume = await runTool(env, loseReply, "resume_search");
  assert.equal(resume.structuredContent.error.code, "CHECKPOINT_UNAVAILABLE");
  assert.equal((await runTool(env, send, "list_folders")).isError, undefined);
  assert.equal(writes, 1);
});

test("rejecting a replacement password keeps the previously verified credentials available", async () => {
  const env = fixture();
  await configure(env);
  let verifications = 0;
  const relay = relayWith(async (_name, _args, credentials) => {
    assert.equal(credentials.YAHOO_APP_PASSWORD, "fake-test-password");
    return { ok: true };
  }, async credentials => {
    verifications++;
    assert.equal(credentials.YAHOO_APP_PASSWORD, "fake-replacement-password");
    throw mailFailure({authenticationFailed: true, responseText: "private login response"}, "connect", true);
  });
  const rejected = await serve(connect("/connect", undefined, "owner", "owner@example.invalid", "fake-replacement-password"),
    env, relay, env.now);
  assert.equal(rejected.status, 422);
  assert.doesNotMatch(await rejected.text(), /private login response|fake-replacement-password/);
  env.advance();
  const status = JSON.parse((await runTool(env, relay, "connection_status")).content[0].text);
  assert.equal(status.credentialsSaved, true);
  assert.equal(status.yahoo.state, "ready");
  const read = await runTool(env, relay, "list_folders");
  assert.equal(JSON.parse(read.content[0].text).ok, true);
  assert.equal(verifications, 1);
});

test("expired and disconnected search checkpoints cannot be reopened", async () => {
  const env = fixture();
  await configure(env);
  let searches = 0;
  const relay = relayWith(async () => { searches++; return { nextBeforeUid: 31 }; });
  const saved = async () => JSON.parse((await runTool(env, relay, "search_mail", { folder: "INBOX" })).content[0].text).resumeId;
  const expired = await saved();
  env.advance(24 * 60 * 60 * 1000);
  const status = JSON.parse((await runTool(env, relay, "connection_status")).content[0].text);
  assert.equal(status.latestSearch, null);
  assert.equal((await runTool(env, relay, "resume_search", { resumeId: expired })).structuredContent.error.code, "CHECKPOINT_UNAVAILABLE");
  const disconnected = await saved();
  assert.equal((await serve(connect("/disconnect"), env, send, env.now)).status, 200);
  env.advance();
  await configure(env);
  assert.equal((await runTool(env, relay, "resume_search", { resumeId: disconnected })).structuredContent.error.code, "CHECKPOINT_UNAVAILABLE");
  assert.equal(searches, 2);
});

test("a resumed UID search pins mailbox validity and retires the checkpoint after a mailbox rebuild", async () => {
  const env = fixture();
  await configure(env);
  let calls = 0;
  const relay = relayWith(async (_name,args) => {
    if (++calls === 1) return { uidValidity:"91", nextBeforeUid:47 };
    assert.deepEqual(args,{folder:"INBOX",beforeUid:47,uidValidity:"91"});
    const {MailboxChangedError} = await import("../relay/src/common.ts");
    throw mailFailure(new MailboxChangedError("The folder UID validity changed. Restart the search."),"operation",true);
  });
  const first = await runTool(env,relay,"search_mail",{folder:"INBOX"});
  const { resumeId } = JSON.parse(first.content[0].text);
  env.advance();
  const rebuilt = await runTool(env,relay,"resume_search",{resumeId});
  assert.equal(rebuilt.structuredContent.error.code,"mailbox_changed");
  const status = JSON.parse((await runTool(env,relay,"connection_status")).content[0].text);
  assert.equal(status.latestSearch,null);
  assert.equal(status.yahoo.lastFailure.recovery,"verify_folder");
  assert.equal(calls,2);
});

test("opening private setup shows recorded Yahoo evidence without issuing a provider request", async () => {
  const env = fixture();
  await configure(env);
  const page = await serve(new Request("https://site.example/",{headers:{"oai-authenticated-user-id":"owner"}}),env,
    async()=>{throw Error("Setup status must be passive");},env.now);
  assert.equal(page.status,200);
  const html = await page.text();
  assert.match(html,/Last successful Yahoo request at 2026-01-02T00:00:00.000Z/);
  assert.doesNotMatch(html,/fake-test-password/);
});

test("a pending search cannot recreate its checkpoint after disconnect and reconnect to the same mailbox", async () => {
  const env = fixture();
  await configure(env);
  let arrived!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { arrived = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  let searches = 0;
  const relay = relayWith(async () => {
    searches++;
    arrived();
    await held;
    return { uidValidity: "91", nextBeforeUid: 47 };
  });
  const pending = runTool(env, relay, "search_mail", { subject: "Old mailbox search" });
  await started;
  try {
    assert.equal((await serve(connect("/disconnect"), env, send, env.now)).status, 200);
    // A reconnect can claim an expired lease before the old Site invocation finishes.
    env.advance(LEASE_MS);
    await configure(env);
  } finally { release(); }
  const page = JSON.parse((await pending).content[0].text);
  assert.equal(page.nextBeforeUid, 47);
  assert.equal(page.resumeId, undefined);
  const status = JSON.parse((await runTool(env, send, "connection_status")).content[0].text);
  assert.equal(status.credentialsSaved, true);
  assert.equal(status.latestSearch, null);
  assert.equal(env.sql.prepare("SELECT count(*) AS count FROM search_checkpoint").get()!.count, 0);
  const resumed = await runTool(env, relay, "resume_search");
  assert.equal(resumed.structuredContent.error.code, "CHECKPOINT_UNAVAILABLE");
  assert.equal(searches, 1);
});

test("passive status preserves Yahoo history during a relay outage", async () => {
  const env = fixture();
  await configure(env);
  let requests = 0;
  const offline:typeof fetch = async (_input,init) => {
    requests++;
    assert.equal(JSON.parse(String(init?.body)).method,"tools/list");
    throw Error("Simulated relay outage");
  };
  const status = JSON.parse((await runTool(env,offline,"connection_status")).content[0].text);
  assert.equal(status.credentialsSaved,true);
  assert.equal(status.relayReady,false);
  assert.equal(status.yahoo.lastSuccessAt,"2026-01-02T00:00:00.000Z");
  assert.equal(status.yahoo.lastFailure,null);
  assert.equal(requests,1);
});

test("disconnect rolls back credential removal if the checkpoint purge fails", async () => {
  const env = fixture();
  await configure(env);
  const relay = relayWith(async () => ({ uidValidity: "91", nextBeforeUid: 47 }));
  const page = JSON.parse((await runTool(env, relay, "search_mail")).content[0].text);
  assert.ok(page.resumeId);
  env.sql.exec("CREATE TRIGGER purge_fault BEFORE DELETE ON search_checkpoint BEGIN SELECT RAISE(ABORT,'fixture purge error'); END;");
  assert.equal((await serve(connect("/disconnect"), env, send, env.now)).status, 503);
  const status = JSON.parse((await runTool(env, send, "connection_status")).content[0].text);
  assert.equal(status.credentialsSaved, true);
  assert.equal(status.latestSearch.resumeId, page.resumeId);
});
