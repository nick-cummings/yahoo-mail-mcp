export const SITE_URL = "https://yahoo-mail-cleanup-nick.foamyessay4.chatgpt.site";

const style = `
:root{color-scheme:light;font-family:Inter,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;color:#231632;background:#f7f4fb}
*{box-sizing:border-box}body{margin:0}main{max-width:39rem;margin:clamp(2rem,9vh,6rem) auto;padding:0 1.3rem 3rem}
h1{line-height:1.07;letter-spacing:-.055em;font-size:clamp(2.6rem,8vw,4rem);margin:0 0 1.2rem}
p{font-size:1rem;line-height:1.65;margin:.5rem 0 1rem}h2{font-size:1.3rem;margin:0 0 .5rem}
section{background:white;border:1px solid #dcd4e5;border-radius:1rem;padding:clamp(1.1rem,4vw,1.8rem);margin:1.5rem 0}
label{display:block;font-weight:600;margin:1rem 0 .35rem}input{width:100%;font:inherit;padding:.7rem;border:1px solid #9887ab;border-radius:.4rem}
button{font:inherit;font-weight:600;color:white;background:#4f257b;padding:.7rem 1.1rem;border:0;border-radius:.45rem;cursor:pointer}
form button{margin-top:1.1rem}button.secondary{background:white;color:#49276a;border:1px solid #ac98bd}a{color:#542483}
:focus-visible{outline:3px solid #976abb;outline-offset:2px}blockquote{margin:1rem 0;padding-left:1rem;border-left:3px solid #a57cb9;line-height:1.6}
small{font-size:.9rem;color:#5f5068}details{margin:1rem 0}summary{cursor:pointer}.error{color:#992839}.ok{color:#225634}`;
const credentialForm = (prefix: string) => `<form method="post" action="/api/mailbox/connect">
<label for="${prefix}-email">Yahoo email address</label><input id="${prefix}-email" name="email" type="email" maxlength="254" autocomplete="username" required>
<label for="${prefix}-password">Yahoo app password</label><input id="${prefix}-password" name="password" type="password" maxlength="128" autocomplete="off" spellcheck="false" required>
<p><small>Generate one in <a href="https://login.yahoo.com/account/security" target="_blank" rel="noopener noreferrer">Yahoo Account Security</a> under <strong>External connections → Create app password</strong>.</small></p>
<button type="submit">Verify and connect</button></form>`;

const submitScript = `
const notice = document.getElementById("status");
const connectPanel = document.getElementById("setup");
const connectedPanel = document.getElementById("connected");
const fallback = document.getElementById("open-direct");
const manage = document.getElementById("manage");
let working = false;
document.addEventListener("submit", async (event) => {
  const form = event.target;
  if (!(form instanceof HTMLFormElement)) return;
  event.preventDefault();
  if (working) return;
  const path = form.getAttribute("action");
  if (path !== "/api/mailbox/connect" && path !== "/api/mailbox/disconnect") return;
  working = true;
  const button = form.querySelector("button");
  button.disabled = true;
  notice.className = "";
  notice.textContent = path === "/api/mailbox/connect" ? "Checking your Yahoo connection…" : "Disconnecting…";
  fallback.hidden = true;
  try {
    const response = await fetch(path, {
      method: "POST", mode: "same-origin", credentials: "same-origin", redirect: "manual",
      headers: { Accept: "application/json" }, body: new URLSearchParams(new FormData(form)),
    });
    if (!response.headers.get("content-type")?.includes("application/json")) {
      throw new Error("session");
    }
    const result = await response.json();
    if (!response.ok) {
      notice.textContent = result.message || "Setup could not finish. Please try again.";
      notice.className = "error";
      fallback.hidden = response.status !== 401 && response.status !== 403;
      return;
    }
    form.reset();
    notice.textContent = result.message;
    notice.className = "ok";
    connectedPanel.hidden = !result.connected;
    connectPanel.hidden = result.connected;
    manage.hidden = !result.connected;
  } catch {
    notice.textContent = "This view could not confirm your session. Open setup in a new tab and sign in with the ChatGPT account that owns this plugin.";
    notice.className = "error";
    fallback.hidden = false;
  } finally {
    button.disabled = false;
    working = false;
  }
});`;

export function setupPage(connected:boolean, message = "", status=200) {
  const escaped = message.replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;");
  const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(18))));
  const visibleWhen = (visible:boolean) => visible ? "" : " hidden";
  // Initial HTML also supports same-origin form submission when JavaScript is unavailable.
  const markup = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Yahoo Mail Assistant</title><style>${style}</style><main>
    <h1>Yahoo Mail Assistant</h1><p>Search and read your Yahoo mail, organize messages and folders, and save drafts from ChatGPT.</p>
    <p id="status" role="status" aria-live="polite" class="${status >= 400 ? "error" : "ok"}">${escaped}</p>
    <p id="open-direct"${visibleWhen(status === 401 || status === 403)}><a href="${SITE_URL}/" target="_blank" rel="noopener noreferrer">Open setup in a new tab</a></p>
    <section id="connected"${visibleWhen(connected)}><h2>Mailbox credentials saved</h2><p>Open ChatGPT and select <strong>Yahoo Mail Assistant</strong>. Use <strong>connection_status</strong> to see when Yahoo last responded or when to retry.</p><blockquote>Group my latest 100 Yahoo emails by sender. Show two example subjects per sender and ask which groups to move.</blockquote><a href="https://chatgpt.com/">Open ChatGPT</a></section>
    <section id="setup"${visibleWhen(!connected)}><h2>Connect your Yahoo mailbox</h2><p>Your credentials are encrypted and tied to your signed-in ChatGPT account.</p>${credentialForm("setup")}</section>
    <details id="manage"${visibleWhen(connected)}><summary>Manage connection</summary><h2>Replace mailbox credentials</h2>${credentialForm("replace")}<form method="post" action="/api/mailbox/disconnect"><button class="secondary">Disconnect this mailbox</button></form></details>
    <p><a href="https://github.com/nick-cummings/yahoo-mail-mcp">Source and maintenance guide</a></p></main><script nonce="${nonce}">${submitScript}</script></html>`;
  return new Response(markup, {
    status, headers:{"content-type":"text/html; charset=utf-8","cache-control":"no-store","referrer-policy":"same-origin","x-content-type-options":"nosniff","content-security-policy":`default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'self' https://chatgpt.com`},
  });
}
