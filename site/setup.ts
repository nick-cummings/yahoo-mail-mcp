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
const form = `<form method="post" action="/connect">
<label for="email">Yahoo email address</label><input id="email" name="email" type="email" maxlength="254" autocomplete="username" required>
<label for="password">Yahoo app password</label><input id="password" name="password" type="password" maxlength="128" autocomplete="off" spellcheck="false" required>
<p><small>Generate one in <a href="https://login.yahoo.com/account/security" target="_blank" rel="noopener noreferrer">Yahoo Account Security</a> under <strong>External connections → Create app password</strong>.</small></p>
<button type="submit">Verify and connect</button></form>`;

export function setupPage(connected:boolean, message = "", status=200) {
  // All status text comes from fixed server strings and never echoes submitted fields.
  const escaped = message.replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;");
  const notice = escaped ? `<p role="status" class="${status >= 400 ? "error" : "ok"}">${escaped}</p>` : "";
  const content = connected
    ? `<section><h2>Mailbox connected</h2><p>Open ChatGPT and select <strong>Yahoo Mail Cleanup</strong>. Try this prompt.</p><blockquote>Group my latest 100 Yahoo emails by sender. Show two example subjects per sender and ask which groups to move.</blockquote><a href="https://chatgpt.com/">Open ChatGPT</a></section>
       <details><summary>Manage connection</summary><section><h2>Replace mailbox credentials</h2>${form}<form method="post" action="/disconnect"><button class="secondary">Disconnect this mailbox</button></form></section></details>`
    : `<section><h2>Connect your Yahoo mailbox</h2><p>Use an app password so you can revoke access from Yahoo at any time. Your credentials are encrypted and tied to your signed-in ChatGPT account.</p>${form}</section>`;
  return new Response(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Yahoo Mail Cleanup</title><style>${style}</style><main><h1>Yahoo Mail Cleanup</h1><p>Review frequent senders and move selected emails to a review folder or Spam.</p>${notice}${content}<a href="https://github.com/nick-cummings/yahoo-mail-mcp">Source and maintenance guide</a></main></html>`, {
    status, headers:{"content-type":"text/html; charset=utf-8","cache-control":"no-store","referrer-policy":"no-referrer","x-content-type-options":"nosniff","content-security-policy":"default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'self' https://chatgpt.com"},
  });
}
