import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type AddressInfo } from "node:net";
import test from "node:test";
import { ImapFlow } from "imapflow";
import { runWithMailClient } from "../src/mail.ts";

// Exercise ImapFlow itself. A generic EXPUNGE would remove UID 27, which another
// client already marked for deletion before this owner selected UID 18.
for (const uidPlus of [true, false]) {
  test(`permanent delete issues only UID-scoped wire commands (UIDPLUS=${uidPlus})`, {timeout: 5000}, async t => {
    const commands: string[] = [];
    const existing = new Set([18, 27]);
    const deleted = new Set([27]);
    const capabilities = "IMAP4rev1 NAMESPACE" + (uidPlus ? " UIDPLUS" : "");
    const server = createServer(socket => {
      socket.setEncoding("utf8");
      socket.write("* PREAUTH [CAPABILITY " + capabilities + "] Test mailbox\r\n");
      let pending = "";
      socket.on("data", chunk => {
        pending += chunk;
        let boundary: number;
        while ((boundary = pending.indexOf("\r\n")) >= 0) {
          const line = pending.slice(0, boundary);
          pending = pending.slice(boundary + 2);
          const split = line.indexOf(" ");
          const tag = line.slice(0, split), command = line.slice(split + 1);
          commands.push(command);
          const send = (response: string) => socket.write(response + "\r\n");
          if (command === "CAPABILITY") send("* CAPABILITY " + capabilities);
          else if (command === "NAMESPACE") send('* NAMESPACE (("" "/")) NIL NIL');
          else if (command.startsWith("LIST ")) send('* LIST () "/" "INBOX"');
          else if (command.startsWith("SELECT ")) {
            send("* 2 EXISTS");
            send("* FLAGS (\\Deleted \\Seen)");
            send("* OK [PERMANENTFLAGS (\\Deleted \\Seen)] Flags");
            send("* OK [UIDVALIDITY 170] Validity");
            send("* OK [UIDNEXT 28] Next");
          } else if (command.startsWith("UID SEARCH ") && /\bUID 18$/.test(command)) {
            send(existing.has(18) ? "* SEARCH 18" : "* SEARCH");
          } else if (/^UID STORE 18 \+FLAGS(?:\.SILENT)? \(\\Deleted\)$/i.test(command)) {
            deleted.add(18);
          } else if (command === "UID EXPUNGE 18" && uidPlus && deleted.has(18)) {
            existing.delete(18);
            send("* 1 EXPUNGE");
          } else {
            send(tag + " BAD Unsupported test command");
            continue;
          }
          send(tag + " OK Completed");
        }
      });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const client = new ImapFlow({ host: "127.0.0.1", port: (server.address() as AddressInfo).port,
      secure: false, doSTARTTLS: false, logger: false, disableAutoIdle: true, socketTimeout: 2000 });
    t.after(() => { client.close(); server.close(); });
    await client.connect();
    const run = () => runWithMailClient(client, "delete_mail", {uid: 18, uidValidity: "170", confirmPermanent: true});
    if (uidPlus) {
      const result = await run();
      assert.ok(result && typeof result === "object" && "removed" in result, JSON.stringify(result));
      assert.deepEqual(result.removed, [18], commands.join("\n"));
      assert.deepEqual([...existing], [27]);
    } else {
      await assert.rejects(run(), /UIDPLUS/);
      assert.deepEqual([...existing], [18, 27]);
      assert.deepEqual([...deleted], [27]);
    }
    assert.ok(commands.every(command => command !== "EXPUNGE"));
  });
}
