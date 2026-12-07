import assert from "node:assert/strict";
import test from "node:test";
import type { ImapFlow } from "imapflow";
import { MailError, withImapSession } from "../src/mail.ts";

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
  return { calls, run: (error?: unknown) => withImapSession(client, async () => {
    calls.push("operation");
    if (error) throw error;
    return "done";
  }) };
}

const sensitive = "synthetic private mailbox detail";
const failure = (fields: Record<string, unknown>) => Object.assign(new Error(sensitive), fields);

test("temporary, timeout and explicit login rejections produce distinct safe connection errors with no retries", async () => {
  const cases: [Record<string, unknown>, RegExp][] = [
    [{authenticationFailed:true, serverResponseCode:"UNAVAILABLE"}, /temporarily limiting IMAP/],
    [{code:"NoConnection", reason:"Too many simultaneous connections " + sensitive}, /temporarily limiting IMAP/],
    [{authenticationFailed:true, responseText:"[AUTH] Try again later; " + sensitive}, /temporarily limiting IMAP/],
    [{authenticationFailed:true, response:"Account temporarily blocked: " + sensitive}, /temporarily limiting IMAP/],
    [{authenticationFailed:true, reason:"Service temporarily unavailable"}, /temporarily limiting IMAP/],
    [{code:"ETHROTTLE"}, /temporarily limiting IMAP/],
    [{code:"GREETING_TIMEOUT"}, /timed out before the session/],
    [{code:"ETIMEDOUT"}, /timed out before the session/],
    [{authenticationFailed:true, responseStatus:"NO", responseText:sensitive}, /rejected the mailbox login/],
    [{serverResponseCode:"AUTHENTICATIONFAILED"}, /rejected the mailbox login/],
    [{code:"ECONNREFUSED"}, /establish a secure IMAP session/],
  ];
  for (const [fields, expected] of cases) {
    const { calls, run } = fixture({connectError:failure(fields)});
    await assert.rejects(run(), (error: unknown) => {
      assert.ok(error instanceof MailError);
      assert.match(error.message, expected);
      assert.equal(error.message.includes(sensitive), false);
      return true;
    });
    assert.deepEqual(calls, ["connect", "close"]);
  }
});

test("operation failures stay separate from login errors and never replay the operation", async () => {
  for (const [fields, expected] of [
    [{responseStatus:"BAD", responseText:sensitive}, /rejected the requested mailbox command/],
    [{code:"ETIMEOUT"}, /operation timed out/],
    [{code:"NoConnection"}, /connection closed during/],
    [{serverResponseCode:"LIMIT"}, /rate-limited this mailbox operation/],
    [{}, /could not complete the mailbox operation/],
  ] as const) {
    const { calls, run } = fixture();
    await assert.rejects(run(failure(fields)), (error: unknown) => {
      assert.ok(error instanceof MailError);
      assert.match(error.message, expected);
      assert.equal(error.message.includes(sensitive), false);
      return true;
    });
    assert.deepEqual(calls, ["connect", "operation", "logout", "close"]);
  }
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
