import test from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { ImapFlow } from "imapflow";
import type { MessageStructureObject } from "imapflow";
import { prepareMessage } from "../src/messages.ts";
import { MailError } from "../src/common.ts";

const env = { YAHOO_EMAIL: "me@example.org", YAHOO_APP_PASSWORD: "local-fixture" };
const select = { uid: 4, uidValidity: "13" };
type Preview = { folder: string; messages: Array<{
  uid: number; body: string; bodyStatus: string; nextOffset: number | null; sourceTruncated: boolean;
  attachments: Array<{name: string; type: string}>; flags: string[]; subject: string; from: { address: string }[];
}>; missingUids: number[] };
function run(name: string, args: Record<string, unknown>, client: object) {
  return prepareMessage(name, args)(client as ImapFlow, env);
}
const open = async (path: string, opts: object) => {
  assert.equal(path, "INBOX");
  assert.deepEqual(opts, { readOnly: true });
  return { uidValidity: 13n };
};

test("reads an inline alternative from MIME using real ImapFlow transfer and charset decoding without fetching attachments", async () => {
  const structure: MessageStructureObject = { type: "multipart/mixed", childNodes: [
    { type: "multipart/alternative", childNodes: [
      { part: "1.1", type: "text/html" }, { part: "1.2", type: "text/plain" },
    ] },
    { part: "2", type: "text/plain", disposition: "attachment" },
    { part: "3", type: "text/plain", parameters: { name: "roster.csv" } },
    { part: "4", type: "message/rfc822", childNodes: [{ part: "4.1", type: "text/plain" }] },
  ] };
  const client = {
    mailbox: { path: "INBOX" }, usable: true, autoidle() {}, _openDownloads: 0, mailboxOpen: open,
    fetchAll: async (uids: number[], query: object, options: object) => {
      assert.deepEqual(uids, [4]);
      assert.deepEqual(query, { uid: true, envelope: true, flags: true, internalDate: true, bodyStructure: true });
      assert.deepEqual(options, { uid: true });
      return [{ uid: 4, bodyStructure: structure, envelope: { from: [{ address: "sender@example.org" }], subject: "Itinerary" },
        flags: new Set(["\\Flagged"]) }];
    },
    download: ImapFlow.prototype.download,
    fetchOne: async (uid: string | number, query: { bodyParts: unknown[] }, options: { uid: boolean; maxBytes: number }) => {
      assert.equal(Number(uid), 4);
      assert.equal(options.uid, true);
      assert.equal(options.maxBytes, 131073);
      assert.deepEqual(query.bodyParts, ["1.2.mime", { key: "1.2", start: 0, maxLength: 16384 }]);
      return { uid: 4, size: 200, bodyParts: new Map([
        ["1.2.mime", Buffer.from("Content-Type: text/plain; charset=iso-8859-1\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n")],
        ["1.2", Buffer.from("caf=E9=\r\n au lait\r\n")],
      ]) };
    },
  };
  const { messages: [message] } = await run("read_mail", select, client) as Preview;
  assert.equal(message.body, "café au lait\n");
  assert.equal(message.bodyStatus, "available");
  assert.deepEqual(message.flags, ["\\Flagged"]);
  assert.equal(message.from[0].address, "sender@example.org");
  assert.equal(message.subject, "Itinerary");
  assert.deepEqual(message.attachments.map(file => file.name), ["", "roster.csv", ""]);
  assert.equal(message.nextOffset, null);
});

test("bulk read preserves requested order, strips HTML and skips remote assets, attachments, and missing UIDs", async () => {
  const structure = { type: "multipart/related", parameters: { start: "<root>" }, childNodes: [
    { part: "1", type: "image/png" }, { part: "2", type: "text/html", id: "<root>" },
  ] };
  const client = {
    mailbox: { path: "INBOX" }, usable: true, autoidle() {}, _openDownloads: 0, mailboxOpen: open,
    fetchAll: async () => [{ uid: 4, bodyStructure: structure }, { uid: 9, bodyStructure: { type: "application/pdf" } }],
    download: ImapFlow.prototype.download,
    fetchOne: async (uid: string, query: {bodyParts: unknown[]}) => {
      assert.equal(Number(uid), 4);
      assert.deepEqual(query.bodyParts, ["2.mime", { key: "2", start: 0, maxLength: 16384 }]);
      return { uid: 4, size: 500, bodyParts: new Map([
        ["2.mime", Buffer.from("Content-type: text/html; charset=utf-8\r\nContent-transfer-encoding: base64\r\n\r\n")],
        ["2", Buffer.from(Buffer.from("<p>Hello &amp; <b>goodbye</b></p><script>ignored()</script><img src='https://example.org/m.jpg'>").toString("base64"))],
      ]) };
    },
  };
  const result = await run("bulk_read_mail", { uids: [9, 5, 4], uidValidity: "13" }, client) as Preview;
  assert.deepEqual(result.messages.map(row => row.uid), [9, 4]);
  assert.deepEqual(result.missingUids, [5]);
  assert.equal(result.messages[0].bodyStatus, "no_inline_text");
  assert.equal(result.messages[1].body, "Hello & goodbye");
});

test("caps a body and paginates at a Unicode boundary", async () => {
  const content = Buffer.from("🌻" + "x".repeat(140000));
  const client = {
    mailboxOpen: open, fetchAll: async () => [{ uid: 4, bodyStructure: { type: "text/plain" } }],
    download: async (_uid: string, part: string, opts: { maxBytes: number }) => {
      assert.equal(part, "1");
      return { content: Readable.from([content.subarray(0, opts.maxBytes)]) };
    },
  };
  const page = async (offset: number) => (await run("read_mail", { ...select, maxCharacters: 1, offset }, client) as Preview).messages[0];
  const first = await page(0);
  assert.equal(first.body, "🌻");
  assert.equal(first.nextOffset, 1);
  assert.equal(first.sourceTruncated, true);
  assert.equal((await page(1)).body, "x");
});

test("read selection rejects stale validity, duplicates, unbounded reads and mixed single/bulk arguments", async () => {
  await assert.rejects(run("read_mail", { ...select, uidValidity: "10" }, { mailboxOpen: open }), /validity changed/);
  for (const args of [
    { uid: 0, uidValidity: "10" }, { ...select, uids: [4] }, { uid: 4 }, { ...select, offset: -1 },
    { ...select, maxCharacters: 20001 },
  ]) assert.throws(() => prepareMessage("read_mail", args), MailError);
  for (const uids of [[1, 1], [], Array.from({ length: 11 }, (_, i) => i + 1)]) {
    assert.throws(() => prepareMessage("bulk_read_mail", { uids, uidValidity: "13" }), MailError);
  }
});

const drafts = { path: "Brouillons", flags: new Set(["\\Drafts"]) };
test("appends one unsent MIME draft to Yahoo's designated folder, retaining Bcc and UTF-8 content", async () => {
  let count = 0;
  const text = "Café 🌻\nLine two.";
  const client = {
    list: async () => [drafts, { path: "Drafts", flags: new Set() }],
    append: async (folder: string, raw: Buffer, flags: string[]) => {
      count++;
      assert.equal(folder, "Brouillons");
      assert.deepEqual(flags, ["\\Draft"]);
      const [head, body] = raw.toString().split("\r\n\r\n");
      assert.match(head, /^From: me@example.org$/m);
      assert.match(head, /^To: a@example.org$/m);
      assert.match(head, /^Cc: b@example.org$/m);
      assert.match(head, /^Bcc: c@example.org$/m);
      assert.match(head, /^Subject: =\?UTF-8\?[QB]\?/mi);
      assert.match(head, /^MIME-Version: 1\.0$/m);
      assert.match(head, /^Content-Type: text\/plain; charset=utf-8$/mi);
      const decoded = /Content-Transfer-Encoding: base64/i.test(head) ? Buffer.from(body, "base64") :
        Buffer.from(body.replace(/=\r\n/g, "").replace(/=([a-f\d]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16))), "binary");
      assert.equal(decoded.toString().trimEnd().replace(/\r\n/g, "\n"), text);
      return { uid: 42, uidValidity: 12n };
    },
  };
  const result = await run("draft_email", {
    to: ["a@example.org"], cc: ["b@example.org"], bcc: ["c@example.org"], subject: "Résumé", body: text,
  }, client) as { saved: boolean; uid: number; uidValidity: string; messageId: string };
  assert.equal(count, 1);
  assert.equal(result.saved, true);
  assert.equal(result.uid, 42);
  assert.equal(result.uidValidity, "12");
  assert.match(result.messageId, /^<[a-f\d-]+@example\.org>$/);
});

test("saves a recipient-free draft and handles an APPEND success without UIDPLUS", async () => {
  const result = await run("draft_email", { subject: "Reminder", body: "" }, {
    list: async () => [drafts], append: async () => ({ destination: "Brouillons" }),
  }) as { uid: number | null; uidValidity: string | null; saved: boolean };
  assert.equal(result.uid, null);
  assert.equal(result.uidValidity, null);
  assert.equal(result.saved, true);
});

test("rejects header injection, malformed addresses and oversized drafts before accessing Yahoo", () => {
  for (const args of [
    { to: ["me@example.org\r\nBcc: leak@example.org"], body: "hi" },
    { to: ["a@b.com,c@d.com"], body: "hi" }, { cc: ["A <a@example.org>"], body: "hi" },
    { bcc: ["a@b.com/else"], body: "hi" }, { subject: "x\nBcc: z", body: "hi" },
    { body: "é".repeat(10001) }, { body: " " }, { send: true, body: "hi" },
    { cc: Array(26).fill("a@example.org"), to: Array(25).fill("b@example.org"), body: "hi" },
  ]) assert.throws(() => prepareMessage("draft_email", args), MailError);
});

test("requires one selectable, server-designated Drafts folder and reports interrupted appends as unconfirmed", async () => {
  for (const folders of [
    [{ path: "Drafts", flags: new Set() }], [drafts, { ...drafts, path: "Other" }],
    [{ ...drafts, flags: new Set(["\\Drafts", "\\Noselect"]) }], [{ ...drafts, path: "INBOX" }],
  ]) {
    await assert.rejects(run("draft_email", { body: "Hi" }, { list: async () => folders }), /unique selectable/);
  }
  let calls = 0;
  await assert.rejects(run("draft_email", { body: "Hi" }, {
    list: async () => [drafts], append: async () => { calls++; throw Error("disconnected"); },
  }), /unconfirmed.*Message-ID/);
  assert.equal(calls, 1);
});

test("reports attachment metadata truncation and a body that disappears during the read", async () => {
  const parts = [{ type: "text/plain", part: "1" }, ...Array.from({ length: 21 }, (_, index) => ({
    part: String(index + 2), type: "application/pdf", disposition: "attachment",
    dispositionParameters: { filename: String(index) + ".pdf" }, size: 15,
  }))];
  const result = await run("read_mail", select, {
    mailboxOpen: open, fetchAll: async () => [{ uid: 4, bodyStructure: { type: "multipart/mixed", childNodes: parts } }],
    download: async (_uid: string, part: string) => { assert.equal(part, "1"); return {}; },
  });
  assert.ok("messages" in result);
  const [row] = result.messages;
  assert.equal(row.bodyStatus, "unavailable");
  assert.equal(row.attachments.length, 20);
  assert.equal(row.attachmentsTruncated, true);
  assert.deepEqual(row.attachments[0], { name: "0.pdf", type: "application/pdf", sizeBytes: 15 });
  assert.deepEqual(result.missingUids, []);
});
