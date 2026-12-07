import assert from "node:assert/strict";
import {generateKeyPairSync} from "node:crypto";
import test from "node:test";
import {serve} from "./worker.ts";
import {handleRequest} from "../relay/api/mcp.ts";

const keys = generateKeyPairSync("ed25519");
const environment = {
  RELAY_ORIGIN:"https://my-test.vercel.app",
  RELAY_SIGNING_KEY:keys.privateKey.export({type:"pkcs8",format:"der"}).toString("base64"),
};
const publicPem = keys.publicKey.export({type:"spki",format:"pem"}).toString();
const call = (method:string, signedIn:boolean) => new Request("https://site.example/mcp",{
  method:"POST",headers: signedIn ? {"oai-authenticated-user-id":"owner"} : {},
  body:JSON.stringify({jsonrpc:"2.0",id:3, method,params:{name:"search_mail",arguments:{limit:1}}}),
});

test("discovery exposes working schemas with no mailbox configuration",async()=>{
  const res = await serve(call("tools/list",false),{});
  const data = await res.json() as {result:{tools:unknown[]}};
  assert.equal(data.result.tools.length,4);
});
test("tool calls require a platform identity before reaching the relay",async()=>{
  const res = await serve(call("tools/call",false),environment,async()=>{throw new Error("Unexpected network access");});
  assert.equal(res.status,401);
});
test("private endpoint signs a call that the relay accepts and returns its result",async()=>{
  const send:typeof fetch = async(input,init)=>handleRequest(new Request(input,init),publicPem,
    {YAHOO_EMAIL:"test@example.invalid",YAHOO_APP_PASSWORD:"fixture"},async (name,args)=>({name,args}));
  const res=await serve(call("tools/call",true),environment,send);
  const data=await res.json() as {result:{content:{text:string}[]}};
  assert.deepEqual(JSON.parse(data.result.content[0].text),{name:"search_mail",args:{limit:1}});
});
test("unconfigured relay returns an actionable MCP error",async()=>{
  const data=await (await serve(call("tools/call",true),{})).json() as {result:{isError:boolean}};
  assert.equal(data.result.isError,true);
});
