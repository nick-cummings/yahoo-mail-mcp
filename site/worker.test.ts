import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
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
  const data=await res.json() as {result:{tools:unknown[]}};
  assert.equal(data.result.tools.length,5);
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
  assert.deepEqual(await res.json(),{relayReady:true});
});
