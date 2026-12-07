import { MAX_ENVELOPE_BYTES, SERVER_INFO as serverInfo } from "../../shared/protocol.ts";
import { verify } from "node:crypto";
import { TOOLS } from "../../shared/tools.ts";
import { checkConnection, MailError, runMail } from "../src/mail.ts";
import { DIAGNOSTIC_META } from "../../shared/diagnostics.ts";
import { mailFailure, receiptDiagnostic } from "../src/diagnose.ts";
import { SITE_PUBLIC_KEY } from "../src/site-key.ts";

const modernVersion = "2026-07-28";
const legacyVersions = ["2025-11-25", "2025-06-18", "2025-03-26"];
const supportedVersions = [modernVersion, ...legacyVersions];

const capabilities = { tools: {} };

const privateHeaders = { "cache-control": "no-store" };

type ObjectValue = Record<string, unknown>;
type MailEnvironment = { YAHOO_EMAIL: string; YAHOO_APP_PASSWORD: string };
type RunMail = (name: string, args: ObjectValue, env: MailEnvironment) => Promise<unknown>;
type RpcId = string | number | null;

function object(value: unknown): value is ObjectValue {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function pdfContent(value: ObjectValue) {
  const images: ObjectValue[] = [];
  function extractImage(page: ObjectValue) {
    const { pageImage, ...metadata } = page;
    if (pageImage === undefined) return metadata;
    if (!object(pageImage) || pageImage.mimeType !== "image/jpeg" || typeof pageImage.data !== "string") {
      throw mailFailure(new MailError("The PDF reader returned an invalid page image."), "processing", true);
    }
    images.push({ type: "image", mimeType: "image/jpeg", data: pageImage.data });
    return metadata;
  }
  const metadata = extractImage(value);
  if (Array.isArray(metadata.pages)) {
    metadata.pages = metadata.pages.map(page => {
      if (!object(page)) throw mailFailure(new MailError("The PDF reader returned invalid page metadata."), "processing", true);
      return extractImage(page);
    });
  }
  return [{ type: "text", text: JSON.stringify(metadata) }, ...images];
}

function mailboxCredentials(value: unknown): MailEnvironment | null {
  if (!object(value)) return null;
  const { YAHOO_EMAIL, YAHOO_APP_PASSWORD } = value;
  if (typeof YAHOO_EMAIL !== "string" || !/^[^@\s]+@[^@\s]+$/.test(YAHOO_EMAIL)
    || YAHOO_EMAIL.length > 320 || typeof YAHOO_APP_PASSWORD !== "string" || !YAHOO_APP_PASSWORD
    || YAHOO_APP_PASSWORD.length > 512 || /[\x00-\x1f\x7f]/.test(YAHOO_EMAIL + YAHOO_APP_PASSWORD)) return null;
  return { YAHOO_EMAIL, YAHOO_APP_PASSWORD };
}

function errorResponse(id: RpcId, code: number, message: string, status: number, data?: ObjectValue) {
  return Response.json({ jsonrpc: "2.0", id, error: { code, message, data } },
    { status, headers: privateHeaders });
}

function httpError(status: number, message: string) {
  return Response.json({ error: message }, { status, headers: privateHeaders });
}

async function readBody(request: Request): Promise<Buffer | null> {
  const reader = request.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks);
      size += value.byteLength;
      if (size > MAX_ENVELOPE_BYTES) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
}

export async function handleRequest(
  request: Request,
  publicKey: string,
  execute: RunMail = runMail,
  verifyMailbox: (env: MailEnvironment) => Promise<unknown> = checkConnection,
): Promise<Response> {
  const timestamp = request.headers.get("x-site-time") ?? "";
  const signature = request.headers.get("x-site-signature") ?? "";
  if (!/^\d{10}$/.test(timestamp) || Math.abs(Math.floor(Date.now() / 1000) - Number(timestamp)) > 90
    || !/^[A-Za-z0-9_-]{86}$/.test(signature)) {
    return httpError(401, "Unauthorized");
  }
  const origin = new URL(request.url).origin;
  if (request.headers.has("origin") && request.headers.get("origin") !== origin) {
    return httpError(403, "Forbidden");
  }
  if (Number(request.headers.get("content-length")) > MAX_ENVELOPE_BYTES) {
    return httpError(413, "Request is too large");
  }
  let body: Buffer | null;
  try {
    body = await readBody(request);
  } catch {
    return httpError(400, "Unreadable request");
  }
  if (!body) return httpError(413, "Request is too large");
  // The Site signs the destination origin, Unix timestamp and exact UTF-8 request body.
  // Only its public key is deployed here. Verify before decoding, parsing or executing.
  const signedBytes = Buffer.concat([Buffer.from(`yahoo-relay-v1\n${origin}\n${timestamp}\n`), body]);
  try {
    if (!verify(null, signedBytes, publicKey, Buffer.from(signature, "base64url"))) {
      return httpError(401, "Unauthorized");
    }
  } catch {
    return httpError(503, "Relay configuration unavailable");
  }
  if (request.method !== "POST") {
    return new Response(null, { status: 405, headers: { ...privateHeaders, Allow: "POST" } });
  }
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    return httpError(415, "Expected application/json");
  }
  let payload: unknown;
  try {
    payload = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
  } catch {
    return errorResponse(null, -32700, "Invalid JSON", 400);
  }
  // Only a signature-verified envelope can supply credentials for this request.
  const envelope = object(payload) && Object.hasOwn(payload, "rpc") ? payload : null;
  const rpc = envelope ? envelope.rpc : payload;
  const mailbox = envelope?.mailbox;
  if (!object(rpc) || rpc.jsonrpc !== "2.0" || typeof rpc.method !== "string") {
    return errorResponse(null, -32600, "Invalid request", 400);
  }
  const { id, method } = rpc;
  const params = rpc.params === undefined ? {} : rpc.params;
  if (id === undefined) {
    if (method === "notifications/initialized" || method === "notifications/cancelled") {
      return new Response(null, { status: 202, headers: privateHeaders });
    }
    return httpError(400, "Expected a request id");
  }
  if (typeof id !== "string" && !(typeof id === "number" && Number.isSafeInteger(id))) {
    return errorResponse(null, -32600, "Invalid request id", 400);
  }
  if (!object(params)) return errorResponse(id, -32602, "Invalid parameters", 400);

  // Vercel ends the invocation at 60s. Reject delayed deliveries that could
  // outlive the Site reservation, allowing a small margin for clock skew.
  if (envelope?.leaseUntil !== undefined && (method === "tools/call" || method === "yahoo/check-connection") &&
      (typeof envelope.leaseUntil !== "number" || !Number.isSafeInteger(envelope.leaseUntil) || envelope.leaseUntil < Date.now() + 63_000)) {
    return errorResponse(id,-32002,"Mailbox reservation expired before execution.",409,{reason:"lease_too_short"});
  }

  const meta = object(params._meta) ? params._meta : {};
  const headerVersion = request.headers.get("mcp-protocol-version");
  const bodyVersion = meta["io.modelcontextprotocol/protocolVersion"];
  const version = headerVersion ?? bodyVersion ?? "2025-03-26";
  if (typeof version !== "string" || !supportedVersions.includes(version)) {
    return errorResponse(id, -32022, "Unsupported protocol version", 400, { supported: supportedVersions });
  }
  const modern = version === modernVersion;
  const checkVersion = modern || bodyVersion !== undefined;
  const versionMismatch = checkVersion && headerVersion !== bodyVersion;
  const methodMismatch = modern && request.headers.get("mcp-method") !== method;
  const nameMismatch = modern && method === "tools/call" && request.headers.get("mcp-name") !== params.name;
  if (versionMismatch || methodMismatch || nameMismatch) {
    return errorResponse(id, -32020, "MCP headers do not match the request", 400);
  }
  const result = (fields: ObjectValue) => {
    const response = modern
      ? { ...fields, resultType: "complete", _meta: { ...(object(fields._meta) ? fields._meta : {}), "io.modelcontextprotocol/serverInfo": serverInfo } }
      : fields;
    return Response.json({ jsonrpc: "2.0", id, result: response }, { headers: privateHeaders });
  };

  switch (method) {
    case "server/discover":
      return result({ supportedVersions, capabilities });
    case "initialize": {
      if (modern) return errorResponse(id, -32601, "Use server/discover", 404);
      const requested = params.protocolVersion;
      if (typeof requested !== "string") return errorResponse(id, -32602, "Missing protocol version", 400);
      const protocolVersion = legacyVersions.includes(requested) ? requested : legacyVersions[0];
      return result({ protocolVersion, capabilities, serverInfo });
    }
    case "ping":
      return result({});
    case "tools/list":
      return result({ tools: TOOLS });
    case "yahoo/check-connection": {
      const credentials = mailboxCredentials(mailbox);
      if (!credentials) return errorResponse(id, -32602, "Supply a Yahoo address and app password.", 400);
      try {
        await verifyMailbox(credentials);
        return result({ connected: true });
      } catch (error) {
        const failure = mailFailure(error, "unknown", true);
        return errorResponse(id, -32001, failure.message, 200, { error: failure.diagnostic });
      }
    }
    case "tools/call": {
      const name = params.name;
      const args = params.arguments === undefined ? {} : params.arguments;
      const tool = TOOLS.find(tool => tool.name === name);
      if (typeof name !== "string" || !tool || !object(args)) {
        return errorResponse(id, -32602, "Unknown tool or invalid arguments", 400);
      }
      const credentials = mailboxCredentials(mailbox);
      if (!credentials) {
        const failure = mailFailure(new MailError("Connect the Yahoo mailbox in the private Site first."), "validation", true);
        return result({ isError: true, structuredContent: { error: failure.diagnostic }, content: [{ type: "text", text: failure.message }] });
      }
      try {
        const value = await execute(name, args, credentials);
        const content = name === "read_pdf_attachment" && object(value) ? pdfContent(value) :
          [{ type: "text", text: JSON.stringify(value) }];
        if (!tool.annotations.readOnlyHint && object(value) &&
            ((Array.isArray(value.unconfirmed) && value.unconfirmed.length > 0) || value.status === "unconfirmed")) {
          return result({ content, _meta: { [DIAGNOSTIC_META]: receiptDiagnostic(value) } });
        }
        return result({ content });
      } catch (error) {
        const failure = mailFailure(error, "unknown", tool.annotations.readOnlyHint);
        return result({ isError: true, structuredContent: { error: failure.diagnostic }, content: [{ type: "text", text: failure.message }] });
      }
    }
    default:
      return errorResponse(id, -32601, "Method not found", modern ? 404 : 200);
  }
}

export default {
  fetch(request: Request) {
    return handleRequest(request, SITE_PUBLIC_KEY);
  },
};
