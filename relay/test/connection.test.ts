import assert from "node:assert/strict";
import test from "node:test";
import { readMailDiagnostic, type MailDiagnostic } from "../../shared/diagnostics.ts";
import { mailFailure } from "../src/diagnose.ts";
import type { ImapFlow } from "imapflow";
import { MailError, runMail, withImapSession } from "../src/mail.ts";

function fixture(options: { connectError?: Error; logout?: () => Promise<void>; usable?: boolean } = {}) {
  const calls: string[] = [];
  const client = {
    usable: options.usable ?? true,
    async connect() {
      calls.push("connect");
      if (options.connectError) throw options.connectError;
    },
    async logout() { calls.push("logout"); await options.logout?.(); },
    close() { calls.push("close"); },
  } as unknown as ImapFlow;
  return { calls, run: (error?: unknown, readOnly = false) => withImapSession(client, async () => {
    calls.push("operation");
    if (error) throw error;
    return "done";
  }, readOnly) };
}

const sensitive = "synthetic private mailbox detail";
const failure = (fields: Record<string, unknown>) => Object.assign(new Error(sensitive), fields);

test("login replies distinguish provider evidence from temporary backend errors, auth and transport failures", async () => {
  type Case = [Record<string, unknown>, MailDiagnostic["code"], MailDiagnostic["providerSignal"], boolean];
  const cases: Case[] = [
    [{authenticationFailed:true, serverResponseCode:"UNAVAILABLE"}, "provider_unavailable", "UNAVAILABLE", true],
    [{code:"NoConnection", reason:"Too many simultaneous connections " + sensitive}, "connection_limit", "CONNECTION_LIMIT_TEXT", true],
    [{authenticationFailed:true, responseText:"[AUTH] Try again later; " + sensitive}, "provider_unavailable", "TEMPORARY_TEXT", true],
    [{authenticationFailed:true, response:"Account temporarily blocked: " + sensitive}, "provider_unavailable", "TEMPORARY_TEXT", true],
    [{authenticationFailed:true, reason:"Service temporarily unavailable"}, "provider_unavailable", "TEMPORARY_TEXT", true],
    [{serverResponseCode:"LIMIT"}, "connection_limit", "LIMIT", true],
    [{serverResponseCode:"TRYLATER"}, "provider_unavailable", "TRYLATER", true],
    [{code:"ETHROTTLE",authenticationFailed:true}, "rate_limited", "ETHROTTLE", true],
    [{responseText:"Too many requests from this client."}, "rate_limited", "THROTTLE_TEXT", true],
    [{code:"GREETING_TIMEOUT"}, "connection_timeout", "TIMEOUT", false],
    [{code:"ETIMEDOUT"}, "connection_timeout", "TIMEOUT", false],
    [{authenticationFailed:true, responseStatus:"NO", responseText:sensitive}, "authentication_rejected", "LOGIN_REJECTED", false],
    [{serverResponseCode:"AUTHENTICATIONFAILED"}, "authentication_rejected", "AUTHENTICATIONFAILED", false],
    [{code:"ECONNREFUSED"}, "connection_failed", null, false],
    [{reason:sensitive,serverResponseCode:sensitive}, "connection_failed", null, false],
  ];
  for (const [fields, code, providerSignal, cooldownRecommended] of cases) {
    const { calls, run } = fixture({connectError:failure(fields)});
    await assert.rejects(run(), (error: unknown) => {
      assert.ok(error instanceof MailError);
      assert.deepEqual(readMailDiagnostic(error.diagnostic), {
        code, stage:"connect", operationStarted:false, providerSignal, cooldownRecommended,
        recovery: code === "authentication_rejected" ? "check_credentials" : "wait",
      });
      assert.doesNotMatch(JSON.stringify(error) + error.message, new RegExp(sensitive));
      if (code === "provider_unavailable") assert.doesNotMatch(error.message, /throttl|connection limit|password/i);
      return true;
    });
    assert.deepEqual(calls, ["connect", "close"]);
  }
});

test("command refusals preserve scope, separate read and write recovery, and never replay", async () => {
  type Case = [Record<string, unknown>, MailDiagnostic["code"], MailDiagnostic["providerSignal"], boolean, MailDiagnostic["recovery"]];
  const cases: Case[] = [
    [{responseStatus:"BAD", responseText:sensitive}, "operation_failed", "BAD", false, "verify_folder"],
    [{code:"ETIMEOUT"}, "connection_timeout", "TIMEOUT", false, "retry_read"],
    [{code:"NoConnection"}, "connection_failed", "DISCONNECTED", false, "retry_read"],
    [{serverResponseCode:"limit"}, "command_limit", "LIMIT", false, "verify_folder"],
    [{serverResponseCode:"INUSE"}, "resource_in_use", "INUSE", false, "verify_folder"],
    [{serverResponseCode:"UNAVAILABLE"}, "provider_unavailable", "UNAVAILABLE", true, "wait"],
    [{code:"ETHROTTLE"}, "rate_limited", "ETHROTTLE", true, "wait"],
    [{}, "operation_failed", null, false, "retry_read"],
  ];
  for (const [fields, code, providerSignal, cooldownRecommended, readRecovery] of cases) {
    for (const readOnly of [true, false]) {
      const { calls, run } = fixture();
      await assert.rejects(run(failure(fields), readOnly), (error: unknown) => {
        assert.ok(error instanceof MailError);
        assert.deepEqual(readMailDiagnostic(error.diagnostic), {
          code, stage:"operation", operationStarted:true, recovery: readOnly ? readRecovery : "verify_before_retry",
          providerSignal, cooldownRecommended,
        });
        assert.doesNotMatch(JSON.stringify(error) + error.message, new RegExp(sensitive));
        return true;
      });
      assert.deepEqual(calls, ["connect", "operation", "logout", "close"]);
    }
  }
});

test("argument validation happens before opening a session and guard strips unknown fields and signals", async () => {
  for (const [name,args] of [["delete_mail",{uid:1}],["read_pdf_attachment",{uid:1}]] as const) {
    let sessions = 0;
    await assert.rejects(runMail(name,args,{YAHOO_EMAIL:"",YAHOO_APP_PASSWORD:""},async () => {
      sessions++; throw new Error("Unexpected IMAP access.");
    }), (e: unknown) => {
      assert.ok(e instanceof MailError);
      const diagnostic = readMailDiagnostic(e.diagnostic);
      assert.deepEqual(diagnostic, {code:"invalid_input",stage:"validation",operationStarted:false,
        recovery:"correct_input",providerSignal:null,cooldownRecommended:false});
      assert.deepEqual(readMailDiagnostic({...diagnostic, protocol:sensitive}), diagnostic);
      for (const malformed of [{providerSignal:sensitive},{code:sensitive},{stage:sensitive},{operationStarted:0},
        {cooldownRecommended:"false"},{recovery:sensitive}]) {
        assert.equal(readMailDiagnostic({...diagnostic,...malformed}), null);
      }
      return true;
    });
    assert.equal(sessions, 0);
  }
  assert.equal(mailFailure(failure({code:"ETHROTTLE"}),"processing",true).diagnostic?.cooldownRecommended,false);
});

test("graceful logout preserves successful operation results and validated tool errors", async () => {
  const first = fixture();
  assert.equal(await first.run(), "done");
  assert.deepEqual(first.calls, ["connect", "operation", "logout", "close"]);
  const second = fixture({logout:async () => {throw failure({code:"NoConnection"});}});
  const validity = new MailError("The selected folder UID validity changed.");
  await assert.rejects(second.run(validity), error => error === validity);
  assert.deepEqual(second.calls, ["connect", "operation", "logout", "close"]);
  const closed = fixture({usable:false});
  assert.equal(await closed.run(), "done");
  assert.deepEqual(closed.calls, ["connect", "operation", "close"]);
});

test("an unresponsive LOGOUT is bounded and the completed operation is returned", {timeout:3000}, async () => {
  const {run, calls} = fixture({logout:() => new Promise<void>(() => {})});
  assert.equal(await run(), "done");
  assert.deepEqual(calls, ["connect", "operation", "logout", "close"]);
});
