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
  uid: number; body: string; bodyStatus: string; bodyFormat: "plain" | "html" | "mixed" | null;
  availableBodyFormats: ("plain" | "html")[]; nextOffset: number | null; sourceTruncated: boolean; sourceStatus?: string;
  bodyReadHint?: string; htmlSourceParts?: {part:string; status:string; expectedEncodedBytes:number|null; receivedEncodedBytes:number}[];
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

type SectionRange = { key: string; start: number; maxLength: number };

function htmlSection(part: string, raw: Buffer, encoding = "8bit", maxReplyBytes = Infinity) {
  const structure: MessageStructureObject = {
    type: "text/html", part, size: raw.length, encoding, parameters: { charset: "utf-8" },
  };
  const ranges: SectionRange[] = [];
  const fetchOne = async (uid: string | number, query: {bodyParts: (SectionRange | string)[]}, opts: {uid: boolean; binary?: boolean}) => {
    assert.equal(Number(uid), 4);
    assert.equal(opts.uid, true);
    assert.equal(opts.binary, false);
    assert.equal(query.bodyParts.length, 1);
    const range = query.bodyParts[0];
    if (typeof range === "string") {
      assert.equal(range, part);
      return {uid: 4, bodyParts: new Map([[part, raw]]), partialOrigins: new Map<string, number>()};
    }
    assert.equal(range.key.toLowerCase(), part, "only the selected inline HTML part may be downloaded");
    assert.ok(range.maxLength > 0);
    ranges.push(range);
    return { uid: 4, bodyParts: new Map([[part, raw.subarray(range.start, range.start + Math.min(maxReplyBytes, range.maxLength))]]),
      partialOrigins: new Map([[part, range.start]]) };
  };
  return { structure, fetchOne, ranges };
}

test("bulk read preserves requested order, strips HTML and skips remote assets, attachments, and missing UIDs", async () => {
  const html = "<p>Hello &amp; <b>goodbye</b></p><script>ignored()</script><img src='https://example.org/m.jpg'>";
  const section = htmlSection("2", Buffer.from(Buffer.from(html).toString("base64")), "base64");
  const structure = { type: "multipart/related", parameters: { start: "<root>" }, childNodes: [
    { part: "1", type: "image/png" }, { ...section.structure, id: "<root>" },
  ] };
  const client = {
    mailboxOpen: open, fetchOne: section.fetchOne,
    fetchAll: async () => [{ uid: 4, bodyStructure: structure }, { uid: 9, bodyStructure: { type: "application/pdf" } }],
  };
  const result = await run("bulk_read_mail", { uids: [9, 5, 4], uidValidity: "13" }, client) as Preview;
  assert.deepEqual(result.messages.map(row => row.uid), [9, 4]);
  assert.deepEqual(result.missingUids, [5]);
  assert.equal(result.messages[0].bodyStatus, "no_inline_text");
  assert.equal(result.messages[1].body, "Hello & goodbye");
  assert.equal(result.messages[1].bodyFormat, "html");
});

// A statement notification like Citi’s has two complete, materially different bodies.
// The HTML bill sits inside both an email layout table and a related MIME part.
function statementMailbox() {
  const plain = "Follow this link to view your message: https://example.invalid/statement.";
  const html = `<table role="presentation"><tr><td><h2>Your statement</h2>
    <table><tr><td>&nbsp;</td><td></td><td></td></tr><tr><th>Minimum payment due</th><td>$94</td></tr>
    <tr><th>Payment due date</th><td>December 9</td></tr></table>
    </td></tr></table>`;
  const section = htmlSection("1.2.2", Buffer.from(html));
  const structure: MessageStructureObject = { type: "multipart/mixed", childNodes: [
    { type: "multipart/alternative", childNodes: [
      { part: "1.1", type: "text/plain" },
      { type: "multipart/related", parameters: { start: "<statement>" }, childNodes: [
        { part: "1.2.1", type: "image/png" },
        { ...section.structure, id: "<statement>" },
      ] },
    ] },
    { part: "2", type: "text/html", disposition: "attachment", dispositionParameters: { filename: "extras.html" } },
  ] };
  const rows = [
    { uid: 4, bodyStructure: structure },
    { uid: 7, bodyStructure: { type: "multipart/mixed", childNodes: [
      { part: "1", type: "text/plain" }, { part: "2", type: "text/html", disposition: "attachment" },
    ] } },
  ];
  const downloads: string[] = [];
  const contents = new Map([["4/1.1", plain], ["7/1", "Plain text only"]]);
  const client = {
    mailboxOpen: open,
    fetchAll: async (uids: number[]) => rows.filter(row => uids.includes(row.uid)),
    fetchOne: async (...args: Parameters<typeof section.fetchOne>) => {
      downloads.push(args[0] + "/1.2.2");
      return section.fetchOne(...args);
    },
    download: async (uid: string, part: string) => {
      const key = uid + "/" + part;
      downloads.push(key);
      assert.ok(contents.has(key), "Unexpected MIME part requested: " + key);
      return { content: Readable.from([Buffer.from(contents.get(key)!)]) };
    },
  };
  return { client, downloads, plain };
}

function checkStatementTable(body: string) {
  const lines = body.split("\n");
  const amountRow = lines.findIndex(line => /minimum payment due[ \t|:]+\$94/i.test(line));
  const dateRow = lines.findIndex(line => /payment due date[ \t|:]+December 9/i.test(line));
  assert.ok(amountRow >= 0, "Minimum payment amount must remain paired with its label");
  assert.ok(dateRow > amountRow, "Due date must remain paired with its label on its own row");
  assert.doesNotMatch(body, /<table|example\.invalid/i);
  assert.ok(lines.every(line => !/^\s*\|[\s|]*$/.test(line)), "Layout spacers should not become visible rows");
}

test("read_mail can recover the statement table after a complete link-only plain-text preview", async () => {
  const { client, plain, downloads } = statementMailbox();
  for (const bodyFormat of [undefined, "auto", "plain"]) {
    const args = bodyFormat ? { ...select, bodyFormat } : select;
    const [message] = (await run("read_mail", args, client) as Preview).messages;
    assert.equal(message.body, plain);
    assert.equal(message.bodyFormat, "plain");
    assert.deepEqual([...message.availableBodyFormats].sort(), ["html", "plain"]);
    assert.equal(message.nextOffset, null);
    assert.equal(message.sourceTruncated, false);
  }
  const [message] = (await run("read_mail", { ...select, bodyFormat: "html" }, client) as Preview).messages;
  assert.equal(message.bodyFormat, "html");
  assert.equal(message.bodyStatus, "available");
  assert.equal(message.nextOffset, null);
  assert.equal(message.sourceTruncated, false);
  checkStatementTable(message.body);
  assert.deepEqual(downloads, ["4/1.1", "4/1.1", "4/1.1", "4/1.2.2"]);
});

test("bulk_read_mail returns a per-message HTML preview that read_mail can continue in the same format", async () => {
  const { client, downloads } = statementMailbox();
  const bulk = await run("bulk_read_mail", { uidValidity: "13", uids: [7, 4], bodyFormat: "html", maxCharacters: 21 }, client) as Preview;
  assert.deepEqual(bulk.messages.map(row => row.uid), [7, 4]);
  const [plainOnly, bill] = bulk.messages;
  assert.equal(plainOnly.bodyFormat, null);
  assert.equal(plainOnly.body, "");
  assert.equal(plainOnly.bodyStatus, "format_unavailable");
  assert.deepEqual(plainOnly.availableBodyFormats, ["plain"]);
  assert.equal(plainOnly.nextOffset, null);
  assert.equal(bill.bodyFormat, "html");
  assert.equal(bill.nextOffset, 21);
  assert.equal(bill.bodyStatus, "available");
  const [next] = (await run("read_mail", { ...select, bodyFormat: "html", offset: bill.nextOffset }, client) as Preview).messages;
  assert.equal(next.nextOffset, null);
  checkStatementTable(bill.body + next.body);
  assert.deepEqual(downloads, ["4/1.2.2", "4/1.2.2"]);
});

// Long HTML templates can contain hundreds of kilobytes of invisible styling.
function largeStatementMailbox(styleBytes: number) {
  const html = '<html><head><style>/*' + "a".repeat(styleBytes) + '*/</style></head>' +
    '<body><p>🌻 Statement</p><table><tr><th>Minimum payment due</th><td>$73.42</td></tr>' +
    '<tr><th>Payment due date</th><td>January 17</td></tr></table></body></html>';
  const encoded = Buffer.from(Buffer.from(html).toString("base64").match(/.{1,76}/g)!.join("\r\n"));
  const section = htmlSection("1.2", encoded, "base64");
  const structure: MessageStructureObject = { type: "multipart/mixed", childNodes: [
    { type: "multipart/alternative", childNodes: [
      { type: "text/plain", part: "1.1" }, section.structure,
    ] },
    { type: "application/pdf", part: "2", disposition: "attachment" },
  ] };
  return { mailboxOpen: open, fetchAll: async () => [{ uid: 4, bodyStructure: structure }], fetchOne: section.fetchOne };
}

test("both read tools recover a late billing table through real base64 decoding and Unicode pagination", async () => {
  const client = largeStatementMailbox(180 * 1024);
  const first = (await run("bulk_read_mail", {
    uids: [4], uidValidity: "13", bodyFormat: "html", maxCharacters: 1,
  }, client) as Preview).messages[0];
  assert.equal(first.body, "🌻");
  assert.equal(first.nextOffset, 1);
  assert.equal(first.sourceTruncated, false);
  assert.equal(first.sourceStatus, "complete");
  const rest = (await run("read_mail", {
    ...select, bodyFormat: "html", offset: first.nextOffset,
  }, client) as Preview).messages[0];
  const complete = (await run("read_mail", { ...select, bodyFormat: "html" }, client) as Preview).messages[0];
  assert.equal(rest.sourceTruncated, false);
  assert.equal(rest.nextOffset, null);
  assert.equal(first.body + rest.body, complete.body);
  assert.match(complete.body, /Minimum payment due \| \$73\.42/);
  assert.match(complete.body, /Payment due date \| January 17/);
});

test("a bulk HTML source limit leaves the larger single-message read available", async () => {
  const client = largeStatementMailbox(600 * 1024);
  const preview = (await run("bulk_read_mail", {
    uids: [4], uidValidity: "13", bodyFormat: "html",
  }, client) as Preview).messages[0];
  assert.equal(preview.sourceTruncated, true);
  assert.equal(preview.sourceStatus, "source_limit");
  assert.match(preview.bodyReadHint ?? "", /read_mail/);
  assert.doesNotMatch(preview.body, /73\.42/);
  const single = (await run("read_mail", { ...select, bodyFormat: "html" }, client) as Preview).messages[0];
  assert.equal(single.sourceTruncated, false);
  assert.equal(single.nextOffset, null);
  assert.match(single.body, /Minimum payment due \| \$73\.42/);
});

test("short HTML wire replies resume at the number of bytes Yahoo actually returned", async () => {
  const html = "<p>Statement notification</p><p>Minimum payment due: $73.42</p>";
  const section = htmlSection("2", Buffer.from(html), "8bit", 37);
  const client = { mailboxOpen: open, fetchOne: section.fetchOne, fetchAll: async () => [{
    uid: 4, bodyStructure: {type: "multipart/alternative", childNodes: [{part: "1", type: "text/plain"}, section.structure]},
  }] };
  const message = (await run("read_mail", { ...select, bodyFormat: "html" }, client) as Preview).messages[0];
  assert.match(message.body, /Minimum payment due: \$73\.42/);
  assert.equal(message.sourceStatus, "complete");
  assert.equal(message.sourceTruncated, false);
  assert.deepEqual(section.ranges.map(range => range.start), [0, 37]);
  assert.deepEqual(message.htmlSourceParts,[{part:"2",status:"complete",expectedEncodedBytes:Buffer.byteLength(html),receivedEncodedBytes:Buffer.byteLength(html)}]);
});

test("a repeated early EOF leaves the HTML incomplete and does not fabricate a payment amount", async () => {
  const html = "<p>Minimum payment due: $73.42</p>";
  const section = htmlSection("2", Buffer.from(html), "8bit");
  const actualPrefix = Buffer.from("<p>Minimum pay");
  const client = {
    mailboxOpen: open, fetchAll: async () => [{ uid: 4, bodyStructure: {type: "multipart/mixed",childNodes: [section.structure]} }],
    async fetchOne(uid: string | number, query: {bodyParts: (SectionRange | string)[]}, opts: {uid:boolean}) {
      assert.equal(Number(uid), 4);
      assert.equal(opts.uid, true);
      const request = query.bodyParts[0];
      if (typeof request === "string") {
        assert.equal(request, "2");
        return {uid:4,bodyParts:new Map([[request,actualPrefix]])};
      }
      assert.equal(request.key, "2");
      return {uid:4,bodyParts:new Map([["2",request.start === 0 ? actualPrefix : Buffer.alloc(0)]]),
        partialOrigins:new Map([["2",request.start]])};
    },
  };
  const message = (await run("read_mail", { ...select, bodyFormat: "html" }, client) as Preview).messages[0];
  assert.equal(message.sourceTruncated, true);
  assert.equal(message.sourceStatus, "incomplete_fetch");
  assert.ok(message.bodyReadHint);
  assert.equal(message.htmlSourceParts?.[0].expectedEncodedBytes,Buffer.byteLength(html));
  assert.ok(message.htmlSourceParts![0].receivedEncodedBytes < Buffer.byteLength(html));
  assert.doesNotMatch(message.body, /73\.42/);
});

test("a rendered HTML page can continue beyond the old Unicode offset limit", async () => {
  const prefix = "x".repeat(131072) + "🌻";
  const html = "<p>" + prefix + "Minimum due $73.42</p>";
  const section = htmlSection("2", Buffer.from(html));
  const client = { mailboxOpen: open, fetchOne: section.fetchOne, fetchAll: async () => [{
    uid: 4, bodyStructure: {type: "multipart/mixed", childNodes: [section.structure]},
  }] };
  const page = async (offset: number, maxCharacters: number) => (await run("read_mail",
    {...select, bodyFormat: "html", offset, maxCharacters}, client) as Preview).messages[0];
  const first = await page(131071, 2);
  assert.equal(first.body, "x🌻");
  assert.equal(first.nextOffset, 131073);
  const next = await page(first.nextOffset, 100);
  assert.equal(next.body, "Minimum due $73.42");
  assert.equal(next.nextOffset, null);
  assert.equal(next.sourceStatus, "complete");
});

test("bulk reports truncation only when source extends past its byte budget", async () => {
  const limit = 512 * 1024;
  const start = "<!--", end = "--><p>Done</p>";
  for (const extra of [0, 1]) {
    const source = Buffer.from(start + "x".repeat(limit + extra - start.length - end.length) + end);
    const section = htmlSection("1.2", source);
    const client = { mailboxOpen: open, fetchOne: section.fetchOne,
      fetchAll: async () => [{ uid: 4, bodyStructure: {type: "multipart/mixed", childNodes: [section.structure]} }] };
    const result = await run("bulk_read_mail", {uids: [4], uidValidity: "13", bodyFormat: "html"}, client) as Preview;
    assert.equal(result.messages[0].sourceTruncated, extra > 0);
    if (extra === 0) assert.equal(result.messages[0].body, "Done");
  }
});

test("explicit plain format skips an HTML-only body and invalid formats fail before IMAP", async () => {
  const [noPlain] = (await run("read_mail", { ...select, bodyFormat: "plain" }, {
    mailboxOpen: open, fetchAll: async () => [{ uid: 4, bodyStructure: { type: "text/html" } }],
  }) as Preview).messages;
  assert.equal(noPlain.bodyFormat, null);
  assert.equal(noPlain.body, "");
  assert.equal(noPlain.bodyStatus, "format_unavailable");
  assert.deepEqual(noPlain.availableBodyFormats, ["html"]);
  for (const bodyFormat of ["raw", null, false]) {
    assert.throws(() => prepareMessage("read_mail", { ...select, bodyFormat }), MailError);
    assert.throws(() => prepareMessage("bulk_read_mail", { uidValidity: "13", uids: [4], bodyFormat }), MailError);
  }
});

test("auto reports mixed when independent inline fragments use different formats", async () => {
  const section = htmlSection("2", Buffer.from("<p>Additional details</p>"));
  const client = {
    mailboxOpen: open, fetchOne: section.fetchOne, fetchAll: async () => [{ uid: 4, bodyStructure: {
      type: "multipart/mixed", childNodes: [{ type: "text/plain", part: "1" }, section.structure],
    } }],
    download: async (_uid: string, part: string) => {
      assert.equal(part, "1");
      return { content: Readable.from(["Cover letter"]) };
    },
  };
  const [message] = (await run("read_mail", select, client) as Preview).messages;
  assert.equal(message.bodyFormat, "mixed");
  assert.match(message.body, /Cover letter\s+Additional details/);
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
  assert.deepEqual(row.attachments[0], { name: "0.pdf", type: "application/pdf", sizeBytes: 15, part: "2" });
  assert.deepEqual(result.missingUids, []);
});
