import { MAX_RPC_BYTES, SERVER_INFO as info } from "../shared/protocol.ts";
import { mailboxGateKey, mailboxGateStatus } from "./mailbox-gate.ts";
import { localError, RelayError, recoveryHint, runMailboxCall } from "./mailbox-call.ts";
import { latestCheckpoint, resumeTool } from "./search-checkpoint.ts";
import { TOOLS } from "../shared/tools.ts";

import { disconnectMailbox, hasCredentials, loadCredentials, loadCredentialRecord, normalizeCredentials, saveCredentials, type VaultDB } from "./vault.ts";
import { setupPage, SITE_URL } from "./setup.ts";

type Environment = { RELAY_ORIGIN?: string; RELAY_SIGNING_KEY?: string; MAILBOX_ENCRYPTION_KEY?: string; DB?: VaultDB };
const statusTool = {
  name: "connection_status", title: "Check Yahoo connection",
  description: "Check saved credentials, relay health, last Yahoo outcome, cooldown and resumable search. This tool never opens a Yahoo session.",
  annotations: { readOnlyHint:true, destructiveHint:false, idempotentHint:true, openWorldHint:false },
  inputSchema: { type:"object", additionalProperties:false, properties:{} },
};
const setupHint = "Open the [private setup page](" + SITE_URL + "/), select Verify and connect, then retry in ChatGPT.";
type Rpc = { jsonrpc?: string; id?: number | string; method?: string; params?: Record<string, unknown> };
const noStore = { "cache-control": "no-store" };
const versions = ["2026-07-28", "2025-11-25", "2025-06-18", "2025-03-26"];
const json = (value: unknown, status = 200) => Response.json(value, { status, headers: noStore });
const failure = (text: string) => ({ isError: true, content: [{ type: "text", text }] });



export async function signedRelay(body: string, env: Environment, fetcher: typeof fetch = fetch) {
  if (!env.RELAY_ORIGIN || !env.RELAY_SIGNING_KEY) throw new RelayError("relay-configuration");
  if (!URL.canParse(env.RELAY_ORIGIN)) throw new RelayError("relay-origin");
  const url = new URL(env.RELAY_ORIGIN);
  if (url.protocol !== "https:" || url.href !== url.origin + "/" || !url.hostname.endsWith(".vercel.app")) {
    throw new RelayError("relay-origin");
  }
  const timestamp = String(Math.floor(Date.now() / 1000));
  let raw:Uint8Array<ArrayBuffer>;
  try { raw = Uint8Array.from(atob(env.RELAY_SIGNING_KEY), byte => byte.charCodeAt(0)); } catch { throw new RelayError("signing-key"); }
  const key = await crypto.subtle.importKey("pkcs8", raw, "Ed25519", false, ["sign"]).catch(()=>{ throw new RelayError("signing-key"); });
  const data = new TextEncoder().encode(["yahoo-relay-v1", url.origin, timestamp, body].join("\n"));
  const signature = new Uint8Array(await crypto.subtle.sign("Ed25519", key, data));
  const encoded = btoa(String.fromCharCode(...signature)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
  return fetcher(url.origin + "/api/mcp", {
    method: "POST", redirect: "manual", signal: AbortSignal.timeout(48_000),
    headers: { "content-type": "application/json", "x-site-time": timestamp, "x-site-signature": encoded, "mcp-protocol-version": "2025-11-25" }, body,
  }).catch(()=>{ throw new RelayError("relay-network"); });
}

async function relayCatalog(env: Environment, fetcher: typeof fetch) {
  const request = JSON.stringify({jsonrpc: "2.0", id: 1, method: "tools/list"});
  const response = await signedRelay(request, env, fetcher);
  if (!response.ok) return { relayReady: false, stage: "relay-response", status: response.status };
  const rpc = await response.json() as { result?: { tools?: { name: string; inputSchema?:unknown }[] } };
  const names = rpc.result?.tools?.map(tool => tool.name);
  if (!names || names.length !== TOOLS.length || !TOOLS.every(tool => rpc.result!.tools!.some(published => published.name === tool.name && JSON.stringify(published.inputSchema) === JSON.stringify(tool.inputSchema)))) {
    return { relayReady: false, stage: "tool-catalog-mismatch" };
  }
  return { relayReady: true, tools: [statusTool.name, resumeTool.name, ...names] };
}

async function readText(request: Request, maxBytes: number): Promise<string> {
  const reader = request.body?.getReader();
  if (!reader) throw new Error("Missing request");
  const bytes = [];
  let length = 0;
  try {
    for (;;) {
      const {done, value} = await reader.read();
      if (done) break;
      length += value.length;
      if (length > maxBytes) { await reader.cancel(); throw new Error("Request too large"); }
      bytes.push(value);
    }
  } finally { reader.releaseLock(); }
  const buffer = new Uint8Array(length);
  let offset = 0;
  for (const chunk of bytes) { buffer.set(chunk, offset); offset += chunk.length; }
  return new TextDecoder().decode(buffer);
}

async function readRpc(request: Request): Promise<Rpc> {
  const input = JSON.parse(await readText(request, MAX_RPC_BYTES));
  if (!input || typeof input !== "object" || input.jsonrpc !== "2.0" || typeof input.method !== "string") throw new Error("Invalid request");
  return input;
}

export async function serve(request: Request, env: Environment, fetcher: typeof fetch = fetch, now:()=>number = Date.now) {
  const url = new URL(request.url);
  const userId = request.headers.get("oai-authenticated-user-id");
  // A private deployment probe checks both runtimes with no user identity or mailbox access.
  if (url.pathname === "/health" && request.method === "GET") {
    if (!env.DB || !env.MAILBOX_ENCRYPTION_KEY) return json({relayReady:false,stage:"storage-configuration"},503);
    try {
      const catalog = await relayCatalog(env, fetcher);
      return json(catalog, catalog.relayReady ? 200 : 503);
    } catch (error) {
      const stage = error instanceof RelayError ? error.stage : "relay-response";
      return json({relayReady:false,stage},503);
    }
  }
  const isConnect = url.pathname === "/api/mailbox/connect" || url.pathname === "/connect";
  const isDisconnect = url.pathname === "/api/mailbox/disconnect" || url.pathname === "/disconnect";
  if (url.pathname === "/" || isConnect || isDisconnect) {
    const wantsJson = request.headers.get("accept")?.includes("application/json") === true;
    function setupResult(connected:boolean, message:string, status = 200) {
      return wantsJson ? json({connected,message},status) : setupPage(connected,message,status);
    }
    if (!userId) return setupResult(false,"Sign in to the private ChatGPT Site to connect your mailbox.",401);
    if (!env.DB || !env.MAILBOX_ENCRYPTION_KEY) return setupResult(false,"Mailbox storage is being configured.",503);
    try {
      if (url.pathname === "/" && request.method === "GET") {
        const mailbox = await loadCredentials(env.DB,env.MAILBOX_ENCRYPTION_KEY,userId);
        if (!mailbox) return setupPage(false);
        const key = await mailboxGateKey(env.MAILBOX_ENCRYPTION_KEY,mailbox.YAHOO_EMAIL);
        const observed = await mailboxGateStatus(env.DB,key,now());
        const details = [
          observed.lastSuccessAt ? "Last successful Yahoo request at " + observed.lastSuccessAt + "." : "No Yahoo success has been recorded since the connection monitor was enabled.",
          observed.lastFailure && "Last failure at " + observed.lastFailure.at + " during " + observed.lastFailure.stage + " (" + observed.lastFailure.code + ").",
          observed.cooldownUntil && "Mailbox requests are paused until " + observed.cooldownUntil + ".",
          recoveryHint(observed),
        ].filter(Boolean).join(" ");
        return setupPage(true,details);
      }
      if (request.method !== "POST") return new Response(null,{status:405,headers:{allow:"POST"}});
      const origin = request.headers.get("origin");
      if (origin !== url.origin && origin !== SITE_URL) return setupResult(false,"The browser could not verify the setup page. Open the private setup link directly and retry.",403);
      if (isDisconnect) {
        await disconnectMailbox(env.DB,userId);
        return setupResult(false,"Mailbox disconnected.");
      }
      if (!isConnect) return new Response(null,{status:404});
      if (request.headers.get("content-type")?.split(";")[0] !== "application/x-www-form-urlencoded") {
        return new Response(null,{status:415});
      }
      const existing = await hasCredentials(env.DB,userId);
      let mailbox;
      try {
        const fields = new URLSearchParams(await readText(request, 2048));
        mailbox = normalizeCredentials(fields.get("email"),fields.get("password"));
      } catch { return setupResult(existing,"Enter your full Yahoo email address and a Yahoo-generated app password.",400); }
      const key = await mailboxGateKey(env.MAILBOX_ENCRYPTION_KEY,mailbox.YAHOO_EMAIL);
      const context = {db:env.DB,secret:env.MAILBOX_ENCRYPTION_KEY,owner:userId,key};
      const checked = await runMailboxCall(context,{name:"verify",args:{}},"verify",1,(_search,leaseUntil)=>
        signedRelay(JSON.stringify({rpc:{jsonrpc:"2.0",id:1,method:"yahoo/check-connection",params:{}},mailbox,leaseUntil}),env,fetcher),now);
      if (checked.connected !== true) {
        const diagnostic = checked.structuredContent?.error as {code?:string}|undefined;
        const message = checked.content?.map(part=>part.text).filter(Boolean).join(" ") || "The connection could not be verified.";
        return setupResult(existing,message,diagnostic?.code === "authentication_rejected" ? 422 : 503);
      }
      await saveCredentials(env.DB,env.MAILBOX_ENCRYPTION_KEY,userId,mailbox.YAHOO_EMAIL,mailbox.YAHOO_APP_PASSWORD);
      return setupResult(true,"Your Yahoo mailbox is connected.");
    } catch {
      return setupResult(false,"Mailbox setup is temporarily unavailable. Please try again.",503);
    }
  }
  if (url.pathname !== "/mcp") return new Response(null, {status:404});
  if (request.method !== "POST") return new Response(null, {status:405,headers:{allow:"POST"}});
  const origin = request.headers.get("origin");
  if (origin && origin !== url.origin) return new Response(null,{status:403});
  let rpc: Rpc;
  try { rpc = await readRpc(request); } catch { return json({jsonrpc:"2.0",id:null,error:{code:-32700,message:"Invalid request"}},400); }
  const {id, method, params} = rpc;
  const modern = method === "server/discover" || request.headers.get("mcp-protocol-version") === versions[0];
  const reply = (result: Record<string,unknown>) => json({jsonrpc:"2.0",id,result:modern
    ? {...result,resultType:"complete",_meta:{...(result._meta as object|undefined),"io.modelcontextprotocol/serverInfo":info}} : result});
  const error = (code:number, message:string) => json({jsonrpc:"2.0",id:id ?? null,error:{code,message}});
  if (id === undefined) return method?.startsWith("notifications/") ? new Response(null,{status:202}) : error(-32600,"Request id required");
  if (method === "server/discover") return reply({supportedVersions:versions,capabilities:{tools:{}},serverInfo:info});
  if (method === "initialize") {
    const version = String(params?.protocolVersion);
    return reply({protocolVersion:versions.includes(version) ? version : "2025-11-25",capabilities:{tools:{}},serverInfo:info});
  }
  if (method === "ping") return reply({});
  if (method === "tools/list") return reply({ tools:[statusTool,resumeTool, ...TOOLS] });
  if (method !== "tools/call") return error(-32601,"Method not found");
  // Sites verifies the caller before forwarding these platform-owned identity headers.
  if (!userId) return json({error:"ChatGPT sign-in required"},401);
  try {
    if (!env.DB || !env.MAILBOX_ENCRYPTION_KEY) return reply(failure("Mailbox setup is temporarily unavailable."));
    const stored = await loadCredentialRecord(env.DB,env.MAILBOX_ENCRYPTION_KEY,userId);
    const mailbox = stored?.mailbox;
    const key = mailbox ? await mailboxGateKey(env.MAILBOX_ENCRYPTION_KEY,mailbox.YAHOO_EMAIL) : null;
    const context = key && stored ? {db:env.DB,secret:env.MAILBOX_ENCRYPTION_KEY,owner:userId,key,credentialIv:stored.iv} : null;
    if (params?.name === "connection_status") {
      const catalog = await relayCatalog(env,fetcher).catch(()=>({relayReady:false,stage:"relay-unreachable"}));
      const status = context ? await mailboxGateStatus(context.db,context.key,now()) : null;
      const savedSearch = context ? await latestCheckpoint(context,now()) : null;
      const value = {credentialsSaved:!!mailbox,mailboxConnected:!!mailbox,...catalog,
        yahoo:status ? {...status,recovery:recoveryHint(status)} : {state:"unknown",lastSuccessAt:null,lastFailure:null},
        retrySource:"assistant_policy",latestSearch:savedSearch,setupUrl:SITE_URL+"/"};
      return reply({content:[{type:"text",text:JSON.stringify(value)}]});
    }
    const name = params?.name;
    const tool = TOOLS.find(tool=>tool.name === name);
    if (typeof name !== "string" || (!tool && name !== resumeTool.name)) return error(-32602,"Unknown tool");
    if (!mailbox || !context) return reply(failure(setupHint));
    const args = params?.arguments ?? {};
    if (typeof args !== "object" || Array.isArray(args)) return error(-32602,"Invalid tool arguments");
    let resumeId:string|undefined;
    if (name === resumeTool.name) {
      const supplied = (args as Record<string,unknown>).resumeId;
      if (Object.keys(args).some(k=>k!=="resumeId") || (supplied !== undefined && (typeof supplied !== "string" || !/^[a-f0-9-]{36}$/i.test(supplied)))) return error(-32602,"Invalid resumeId");
      resumeId = supplied as string|undefined ?? (await latestCheckpoint(context,now()))?.resumeId;
      if (!resumeId) return reply(localError("CHECKPOINT_UNAVAILABLE","No saved search is available. Start a new search."));
    }
    const mode = name === resumeTool.name || tool?.annotations.readOnlyHint ? "read" : "write";
    return reply(await runMailboxCall(context,{name,args:args as Record<string,unknown>},mode,id,(search,leaseUntil)=>{
      const call = {jsonrpc:"2.0",id,method,params:{name:search.name,arguments:search.args}};
      return signedRelay(JSON.stringify({rpc:call,mailbox,leaseUntil}),env,fetcher);
    },now,resumeId));
  } catch {
    return reply(failure("The assistant could not access mailbox setup or connection history. Check connection_status before retrying. If a change was interrupted, inspect the affected folder."));
  }
}
export default { fetch(request: Request, env: Environment) { return serve(request, env); } };
