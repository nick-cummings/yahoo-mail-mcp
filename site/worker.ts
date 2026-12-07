import { TOOLS } from "../shared/tools.ts";

type Environment = { RELAY_ORIGIN?: string; RELAY_SIGNING_KEY?: string };
type Rpc = { jsonrpc?: string; id?: number | string; method?: string; params?: Record<string, unknown> };
const noStore = { "cache-control": "no-store" };
const info = { name: "yahoo-mail-cleanup", version: "1.0.0" };
const versions = ["2026-07-28", "2025-11-25", "2025-06-18", "2025-03-26"];
const json = (value: unknown, status = 200) => Response.json(value, { status, headers: noStore });
const failure = (text: string) => ({ isError: true, content: [{ type: "text", text }] });

export async function signedRelay(body: string, env: Environment, fetcher: typeof fetch = fetch) {
  if (!env.RELAY_ORIGIN || !env.RELAY_SIGNING_KEY) throw new Error("Relay setup incomplete");
  const url = new URL(env.RELAY_ORIGIN);
  if (url.protocol !== "https:" || url.href !== url.origin + "/" || !url.hostname.endsWith(".vercel.app")) {
    throw new Error("Invalid production relay origin");
  }
  const timestamp = String(Math.floor(Date.now() / 1000));
  const raw = Uint8Array.from(atob(env.RELAY_SIGNING_KEY), byte => byte.charCodeAt(0));
  const key = await crypto.subtle.importKey("pkcs8", raw, "Ed25519", false, ["sign"]);
  const data = new TextEncoder().encode(["yahoo-relay-v1", url.origin, timestamp, body].join("\n"));
  const signature = new Uint8Array(await crypto.subtle.sign("Ed25519", key, data));
  const encoded = btoa(String.fromCharCode(...signature)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
  return fetcher(url.origin + "/api/mcp", {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(48_000),
    headers: { "content-type": "application/json", "x-site-time": timestamp, "x-site-signature": encoded, "mcp-protocol-version": "2025-11-25" }, body,
  });
}

async function readRpc(request: Request): Promise<Rpc> {
  const reader = request.body?.getReader();
  if (!reader) throw new Error("Missing request");
  const bytes = [];
  let length = 0;
  try {
    for (;;) {
      const {done, value} = await reader.read();
      if (done) break;
      length += value.length;
      if (length > 32768) { await reader.cancel(); throw new Error("Request too large"); }
      bytes.push(value);
    }
  } finally { reader.releaseLock(); }
  const buffer = new Uint8Array(length);
  let offset = 0;
  for (const chunk of bytes) { buffer.set(chunk, offset); offset += chunk.length; }
  const input = JSON.parse(new TextDecoder().decode(buffer));
  if (!input || typeof input !== "object" || input.jsonrpc !== "2.0" || typeof input.method !== "string") throw new Error("Invalid request");
  return input;
}

export async function serve(request: Request, env: Environment, fetcher: typeof fetch = fetch) {
  const url = new URL(request.url);
  if (url.pathname === "/" && request.method === "GET") {
    return new Response(home, { headers: { ...noStore, "content-type": "text/html; charset=utf-8", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'" } });
  }
  if (url.pathname !== "/mcp") return new Response(null, {status:404});
  if (request.method !== "POST") return new Response(null, {status:405,headers:{allow:"POST"}});
  const origin = request.headers.get("origin");
  if (origin && origin !== url.origin) return new Response(null,{status:403});
  let rpc: Rpc;
  try { rpc = await readRpc(request); } catch { return json({jsonrpc:"2.0",id:null,error:{code:-32700,message:"Invalid request"}},400); }
  const {id, method, params} = rpc;
  const reply = (result: unknown) => json({ jsonrpc:"2.0", id, result });
  const error = (code:number, message:string) => json({jsonrpc:"2.0",id:id ?? null,error:{code,message}});
  if (id === undefined) return method?.startsWith("notifications/") ? new Response(null,{status:202}) : error(-32600,"Request id required");
  if (method === "server/discover") return reply({supportedVersions:versions,capabilities:{tools:{}},serverInfo:info});
  if (method === "initialize") {
    const version = String(params?.protocolVersion);
    return reply({protocolVersion:versions.includes(version) ? version : "2025-11-25",capabilities:{tools:{}},serverInfo:info});
  }
  if (method === "ping") return reply({});
  if (method === "tools/list") return reply({ tools:TOOLS });
  if (method !== "tools/call") return error(-32601,"Method not found");
  // Sites verifies the caller before forwarding these platform-owned identity headers.
  if (!request.headers.get("oai-authenticated-user-id")) return json({error:"ChatGPT sign-in required"},401);
  if (!TOOLS.some(tool=>tool.name === params?.name)) return error(-32602,"Unknown tool");
  try {
    // The relay uses a separate, private protocol session with a fixed legacy version.
    const body = JSON.stringify({jsonrpc:"2.0",id,method,params:{name:params!.name,arguments:params!.arguments ?? {}}});
    const response = await signedRelay(body, env, fetcher);
    if (!response.ok) return reply(failure("The mail relay is unavailable. Check the production deployment and its signing key."));
    const value = await response.json() as { id?:unknown; result?:unknown; error?:unknown };
    if (value.id !== id || !value.result) return reply(failure("The relay returned an invalid response."));
    return reply(value.result);
  } catch {
    return reply(failure("Could not reach the mail relay. Check deployment settings. If a move was interrupted, search the inbox before retrying."));
  }
}
const home = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Yahoo Mail Cleanup</title><style>
html{color-scheme:light}body{font:17px/1.65 "Inter",system-ui,sans-serif;color:#211836;background:#faf8ff;max-width:40rem;margin:clamp(2rem,10vh,7rem) auto;padding:0 1.4rem}h1{font-size:clamp(2.4rem,7vw,3.6rem);line-height:1.08;letter-spacing:-.05em}h2{font-size:1.2rem;margin-top:2rem}a{color:#5530a1}code{font-size:.9em}blockquote{margin-left:0;border-left:3px solid #9577c7;padding:.25rem 1rem}</style><main>
<h1>Yahoo Mail Cleanup</h1><p>Review frequent senders in your inbox and file the messages you choose.</p>
<h2>Connect Yahoo Mail</h2><p>Generate an app password in <a href="https://login.yahoo.com/account/security">Yahoo Account Security</a>. In the <a href="https://vercel.com/nick-cummings-projects-beae60b9/yahoo-mail-mcp/settings/environment-variables">Vercel project settings</a>, set production variables <code>YAHOO_EMAIL</code> and <code>YAHOO_APP_PASSWORD</code>. Redeploy production to apply changes.</p>
<h2>Start in ChatGPT</h2><p>Open <a href="https://chatgpt.com/plugins">Plugins</a>, select your personal Yahoo Mail Cleanup plugin, and try this prompt.</p>
<blockquote>Show the most frequent senders in my latest 100 Yahoo inbox messages. Give me two subject lines per sender and suggest which groups to review. Wait for my approval before moving messages.</blockquote>
<p><a href="https://github.com/nick-cummings/yahoo-mail-mcp">View source and maintenance instructions</a></p></main></html>`;
export default { fetch(request: Request, env: Environment) { return serve(request, env); } };
