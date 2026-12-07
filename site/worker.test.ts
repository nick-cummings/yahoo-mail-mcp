import { Readable } from "node:stream";
import { pdf } from "../relay/test/fixtures/pdf.ts";
import { TOOLS } from "../shared/tools.ts";
import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { runWithMailClient } from "../relay/src/mail.ts";
import type { MailClient } from "../relay/src/common.ts";
import { serve } from "./worker.ts";
import { handleRequest } from "../relay/api/mcp.ts";
import type { VaultDB } from "./vault.ts";

const keys = generateKeyPairSync("ed25519");
const publicPem = keys.publicKey.export({ type:"spki", format:"pem" }).toString();
const signingKey = keys.privateKey.export({type:"pkcs8",format:"der"}).toString("base64");
function fixture() {
  const sql = new DatabaseSync(":memory:");
  sql.exec("CREATE TABLE yahoo_credentials (owner_id TEXT PRIMARY KEY, iv TEXT NOT NULL, ciphertext TEXT NOT NULL)");
  const DB: VaultDB = {
    prepare(query) {
      const stmt = sql.prepare(query);
      let args:string[] = [];
      const queryHandle = {
        bind(...values:string[]) { args=values; return queryHandle; },
        async first<T>() { return (stmt.get(...args) ?? null) as T|null; },
        async run() { return stmt.run(...args); },
      };
      return queryHandle;
    },
  };
  return {DB,RELAY_ORIGIN:"https://test.vercel.app",RELAY_SIGNING_KEY:signingKey,MAILBOX_ENCRYPTION_KEY:randomBytes(32).toString("base64")};
}
const call = (method:string, userId="", name="search_mail") => new Request("https://site.example/mcp",{
  method:"POST",headers: userId ? {"oai-authenticated-user-id":userId} : {},
  body:JSON.stringify({jsonrpc:"2.0",id:3,method,params:{name,arguments:{limit:1}}}),
});
const connect = (path:string,origin="https://site.example")=>new Request("https://site.example"+path,{
  method:"POST", headers:{origin,"oai-authenticated-user-id":"owner"},
  body:new URLSearchParams({email:"owner@example.invalid",password:"fake-test-password"}),
});
const send:typeof fetch=async(input,init)=>handleRequest(new Request(input,init),publicPem,
  async(name,args)=>({name,args}),async()=>{});

test("discovery works before mailbox configuration, but mail calls require verified identity",async()=>{
  const res=await serve(call("tools/list"),{});
  const data=await res.json() as {result:{tools:{name:string}[]}};
  assert.deepEqual(data.result.tools.map(tool => tool.name), ["connection_status", ...TOOLS.map(tool => tool.name)]);
  assert.equal((await serve(call("tools/call"),fixture(),send)).status,401);
});
test("first-use directs the signed-in account to private setup",async()=>{
  const res=await serve(call("tools/call","owner"),fixture(),send);
  assert.match(await res.text(),/private setup page/);
});
test("setup verifies credentials, persists per account, permits a signed search and disconnects",async()=>{
  const env=fixture();
  assert.equal((await serve(connect("/connect","https://different.example"),env,send)).status,403);
  assert.equal((await serve(connect("/connect"),env,send)).status,200);
  const res=await serve(call("tools/call","owner"),env,send);
  const data=await res.json() as {result:{content:{text:string}[]}};
  assert.deepEqual(JSON.parse(data.result.content[0].text),{name:"search_mail",args:{limit:1}});
  const other=await serve(call("tools/call","another-owner"),env,send);
  assert.match(await other.text(),/private setup page/);
  const status=await serve(call("tools/call","owner","connection_status"),env,send);
  const result=await status.json() as {result:{content:{text:string}[]}};
  assert.equal(JSON.parse(result.result.content[0].text).relayReady,true);
  assert.equal((await serve(connect("/disconnect"),env,send)).status,200);
  assert.match(await (await serve(call("tools/call","owner"),env,send)).text(),/private setup page/);
});
test("an invalid Yahoo login never creates a mailbox connection",async()=>{
  const env=fixture();
  const refuse:typeof fetch=async()=>Response.json({jsonrpc:"2.0",id:1,error:{code:-32001,message:"Yahoo connection failed"}});
  const response=await serve(connect("/connect"),env,refuse);
  assert.equal(response.status,422);
  assert.doesNotMatch(await response.text(),/fake-test-password/);
  assert.match(await (await serve(call("tools/call","owner"),env,send)).text(),/private setup page/);
});

test("deployment probe exercises the signed relay without an account or Yahoo login",async()=>{
  const res=await serve(new Request("https://site.example/health"),fixture(),send);
  assert.equal(res.status,200);
  assert.deepEqual(await res.json(),{relayReady:true,tools:["connection_status", ...TOOLS.map(tool => tool.name)]});
});

test("deployment probe detects a relay still serving the previous catalog", async () => {
  const oldRelay: typeof fetch = async () => Response.json({result:{tools:[{name:"search_mail"}]}});
  const result = await serve(new Request("https://site.example/health"), fixture(), oldRelay);
  assert.equal(result.status, 503);
  assert.equal((await result.json()).stage, "tool-catalog-mismatch");
});

test("owner's bulk read crosses the signed Site and relay and selects the specified folder read-only", async () => {
  const env = fixture();
  await serve(connect("/connect"), env, send);
  const client = {
    async mailboxOpen(path: string, options: unknown) {
      assert.equal(path, "Receipts");
      assert.deepEqual(options, {readOnly: true});
      return { uidValidity: 74n };
    },
    async fetchAll(uids: number[]) {
      assert.deepEqual(uids, [101, 202]);
      return [{uid: 101, flags: new Set(), envelope: {subject: "Receipt"}, bodyStructure: {
        type: "multipart/alternative", childNodes: [{ type: "text/plain", part: "1" }, { type: "text/html", part: "2" }],
      }}];
    },
    async download(uid: string, part: string) {
      assert.equal(uid, "101");
      assert.equal(part, "2");
      return { content: Readable.from(["<table><tr><td>Total</td><td>$12</td></tr></table>"]) };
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
  const response = await serve(request, env, relay);
  const rpc = await response.json();
  assert.equal(rpc.result.isError, undefined);
  const result = JSON.parse(rpc.result.content[0].text);
  assert.equal(result.messages[0].subject, "Receipt");
  assert.equal(result.messages[0].bodyFormat, "html");
  assert.equal(result.messages[0].body, "Total | $12");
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
  assert.equal((await serve(connect("/connect"), env, send)).status, 200);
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
    const rpc = await (await serve(request, env, relay)).json();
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
