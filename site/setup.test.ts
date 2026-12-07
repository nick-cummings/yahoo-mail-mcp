import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { setupPage } from "./setup.ts";
import { serve } from "./worker.ts";
import type { VaultDB } from "./vault.ts";

const origin = "https://setup.example";
const appPassword = "fixture-app-password";

function submit(path: string, fields: Record<string, string>, requestOrigin = origin) {
  return new Request(origin + path, {
    method: "POST",
    headers: {
      accept: "application/json",
      origin: requestOrigin,
      "oai-authenticated-user-id": "setup-owner",
    },
    body: new URLSearchParams(fields),
  });
}

function setupFixture() {
  const actions: string[] = [];
  const DB: VaultDB = {
    prepare(sql) {
      return {
        bind() { return this; },
        async first() { return null; },
        async run() { actions.push(sql); },
      };
    },
  };
  const privateKey = generateKeyPairSync("ed25519").privateKey;
  const env = {
    DB,
    RELAY_ORIGIN: "https://fixture.vercel.app",
    RELAY_SIGNING_KEY: privateKey.export({ type: "pkcs8", format: "der" }).toString("base64"),
    MAILBOX_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
  };
  const verify: typeof fetch = async () => Response.json({ result: { connected: true } });
  return { env, verify, actions };
}

test("setup permits same-origin form posts and authorizes only its nonced inline script", async () => {
  const page = setupPage(false);
  const html = await page.text();
  assert.equal(page.headers.get("referrer-policy"), "same-origin");
  assert.match(html, /<form\b[^>]*action="\/api\/mailbox\/connect"/);
  const directives = new Map((page.headers.get("content-security-policy") ?? "").split(";")
    .map(directive => directive.trim().split(/\s+/))
    .map(([name, ...values]) => [name, values]));
  assert.deepEqual(directives.get("connect-src"), ["'self'"]);
  assert.deepEqual(directives.get("form-action"), ["'self'"]);
  const nonce = html.match(/<script\b[^>]*\bnonce=["']([^"']+)["']/i)?.[1];
  assert.ok(nonce, "the page needs a nonced script for in-place submission");
  assert.deepEqual(directives.get("script-src"), ["'nonce-" + nonce + "'"]);
  const next = await setupPage(false).text();
  assert.ok(!next.includes('nonce="' + nonce + '"'), "each response must get its own nonce");
});

test("in-place connect and disconnect return JSON without a document redirect", async () => {
  const { env, verify, actions } = setupFixture();
  for (const [path, expected] of [["/api/mailbox/connect", true], ["/api/mailbox/disconnect", false]] as const) {
    const response = await serve(submit(path, { email: "test@example.invalid", password: appPassword }), env, verify);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("location"), null);
    assert.match(response.headers.get("content-type") ?? "", /application\/json/i);
    const body = await response.json() as { connected?: boolean };
    assert.equal(body.connected, expected);
    assert.ok(!JSON.stringify(body).includes(appPassword));
  }
  assert.equal(actions.length, 2);
});

test("rejected setup submissions explain the failure in place and never save a credential", async () => {
  const { env, actions } = setupFixture();
  const noMail: typeof fetch = async () => { throw Error("Unexpected relay request"); };
  const invalid = await serve(submit("/api/mailbox/connect", { email: "bad-address", password: appPassword }), env, noMail);
  const crossOrigin = await serve(submit("/api/mailbox/connect", { email: "test@example.invalid", password: appPassword }, "https://other.example"), env, noMail);
  for (const [response, status] of [[invalid, 400], [crossOrigin, 403]] as const) {
    assert.equal(response.status, status);
    assert.match(response.headers.get("content-type") ?? "", /application\/json/i);
    const body = await response.json() as { message?: string };
    assert.ok(body.message?.trim(), "render a useful error to the person completing setup");
    assert.ok(!JSON.stringify(body).includes(appPassword));
  }
  assert.deepEqual(actions, []);
});

test("the rendered submit handler stays on the page and offers a new tab for a blocked session", async () => {
  const html = await setupPage(false).text();
  const script = html.match(/<script\b[^>]*>([\s\S]*?)<\/script>/i)?.[1];
  assert.ok(script);

  // The inline script only needs form submission and the five named UI elements.
  class Form {
    action: string;
    button = { disabled: false };
    constructor(action: string) { this.action = action; }
    getAttribute() { return this.action; }
    querySelector() { return this.button; }
    reset() {}
  }
  const elements = new Map(["status","setup","connected","open-direct","manage"]
    .map(id => [id, { hidden: true, textContent: "", className: "" }]));
  type Submit = (event: {target: Form; preventDefault(): void}) => Promise<void>;
  const listeners = new Map<string, Submit>();
  const document = {
    getElementById: (id: string) => elements.get(id),
    addEventListener: (type: string, handler: Submit) => listeners.set(type, handler),
  };
  let response = Response.json({connected: true, message: "Mailbox connected."});
  const requests: Array<{path: string; options: RequestInit}> = [];
  const fetch = async (path: string, options: RequestInit) => {
    requests.push({path, options});
    return response;
  };
  const FormData = class extends URLSearchParams { constructor() { super({password: appPassword}); } };
  runInNewContext(script, {document, fetch, HTMLFormElement: Form, FormData, URLSearchParams});
  const handleSubmit = listeners.get("submit");
  assert.ok(handleSubmit);
  async function send(action: string) {
    let canceled = false;
    await handleSubmit!({target: new Form(action), preventDefault() { canceled = true; }});
    assert.ok(canceled, "native form navigation would replace the private setup page");
  }

  await send("/api/mailbox/connect");
  assert.equal(requests[0].path, "/api/mailbox/connect");
  assert.equal(requests[0].options.method, "POST");
  assert.equal(requests[0].options.credentials, "same-origin");
  assert.equal(requests[0].options.mode, "same-origin");
  assert.equal(requests[0].options.redirect, "manual");
  assert.equal(new Headers(requests[0].options.headers).get("accept"), "application/json");
  assert.equal(elements.get("status")?.textContent, "Mailbox connected.");
  assert.equal(elements.get("connected")?.hidden, false);

  response = new Response("<html>Access denied</html>", {status: 403, headers: {"content-type": "text/html"}});
  await send("/api/mailbox/disconnect");
  assert.equal(elements.get("open-direct")?.hidden, false);
  assert.match(elements.get("status")?.textContent ?? "", /session|new tab/i);
  await send("https://other.example/connect");
  assert.deepEqual(requests.map(request => request.path), ["/api/mailbox/connect", "/api/mailbox/disconnect"]);
});
