import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { ImapFlow, type MessageStructureObject } from "imapflow";
import { createCanvas, loadImage } from "@napi-rs/canvas";
import { MailError, type MailClient } from "../src/common.ts";
import { preparePdf } from "../src/pdf.ts";
import { runMail, withImapSession } from "../src/mail.ts";
import { attachmentInfo } from "../src/attachments.ts";
import { pdf } from "./fixtures/pdf.ts";

// The third page contains one inline pixel image and has no embedded text.
const statement = pdf([
  "BT /F1 12 Tf 40 750 Td (Minimum payment due: $94.00) Tj 0 -18 Td (Due date: December 9) Tj ET",
  "BT /F1 12 Tf 40 750 Td (Activity continued on page two) Tj ET",
  "q 60 0 0 60 40 690 cm BI /W 1 /H 1 /CS /RGB /BPC 8 /F /AHx ID FF0000> EI Q",
]);

const selection = { uid: 17, uidValidity: "83", part: "2", folder: "Bills" };
type Part = MessageStructureObject;
const part = (changes: Partial<Part> = {}): Part => ({
  part: "2", type: "application/pdf", disposition: "attachment",
  dispositionParameters: { filename: "statement.pdf" }, size: statement.length, ...changes,
});
const mixed = (...childNodes: Part[]): Part => ({ type: "multipart/mixed", childNodes });
type Params = Record<string, unknown>;

function fixture(options: { tree?: Part; bytes?: Buffer; validity?: bigint; missing?: boolean; vanishedPart?: boolean } = {}) {
  const calls = { folders: [] as string[], fetched: [] as number[], downloaded: [] as string[] };
  const bytes = options.bytes ?? statement;
  const client = {
    async mailboxOpen(folder: string, opts: {readOnly: boolean}) {
      calls.folders.push(folder);
      assert.deepEqual(opts, { readOnly: true });
      return { uidValidity: options.validity ?? 83n };
    },
    async fetchOne(uid: number, fields: {uid?: boolean; bodyStructure?: boolean}, opts: {uid: boolean}) {
      calls.fetched.push(uid);
      assert.deepEqual(opts, { uid: true });
      assert.equal(fields.bodyStructure, true);
      assert.equal(uid, selection.uid);
      return options.missing ? false : { uid, bodyStructure: options.tree ?? mixed({part:"1",type:"text/plain"}, part()) };
    },
    async download(uid: string, section: string, opts: {uid?: boolean; maxBytes?: number}) {
      assert.equal(Number(uid), selection.uid);
      assert.equal(opts.uid, true);
      assert.equal(opts.maxBytes, 5 * 1024 * 1024 + 1);
      calls.downloaded.push(section);
      return options.vanishedPart ? {} : { content: Readable.from([bytes]) };
    },
  } as unknown as MailClient;
  const read = (extra: Params) => preparePdf("read_pdf_attachment", { ...selection, ...extra })(client);
  return {
    calls, client,
    async run(extra: Params = {}) {
      const result = await read(extra);
      assert.ok(!("pages" in result));
      return result;
    },
    async range(extra: Params) {
      const result = await read(extra);
      assert.ok("pages" in result);
      return result;
    },
  };
}

test("extracts labeled bill figures from the selected MIME part and returns page identity", async () => {
  const { calls, run } = fixture();
  const result = await run();
  assert.match(result.text, /Minimum payment due:\s*\$94\.00/);
  assert.match(result.text, /Due date:\s*December 9/);
  assert.doesNotMatch(result.text, /Activity continued/);
  assert.equal(result.status, "text");
  assert.equal(result.pageImage, undefined);
  assert.equal(result.folder, "Bills");
  assert.equal(result.uidValidity, "83");
  assert.equal(result.uid, 17);
  assert.equal(result.part, "2");
  assert.equal(result.name, "statement.pdf");
  assert.equal(result.page, 1);
  assert.equal(result.pageCount, 3);
  assert.equal(result.nextPage, 2);
  assert.equal(result.nextOffset, null);
  assert.deepEqual(calls, { folders: ["Bills"], fetched: [17], downloaded: ["2"] });
});

test("continues a page at the returned offset and only then advances to another page", async () => {
  const { run } = fixture();
  const whole = await run();
  const first = await run({ maxCharacters: 12 });
  assert.equal(first.nextOffset, 12);
  assert.equal(first.nextPage, null);
  const rest = await run({ offset: first.nextOffset });
  assert.equal(first.text + rest.text, whole.text);
  assert.equal(rest.nextOffset, null);
  assert.equal(rest.nextPage, 2);
  const second = await run({ page: rest.nextPage });
  assert.match(second.text, /page two/);
  assert.doesNotMatch(second.text, /Minimum payment due/);
  assert.equal(second.nextPage, 3);
  const scan = await run({ page: second.nextPage, renderPage: false });
  assert.equal(scan.status, "no_text");
  assert.equal(scan.pageImage, undefined);
  assert.match(scan.renderHint ?? "", /renderPage/);
  assert.equal(scan.text, "");
  assert.equal(scan.nextPage, null);
  assert.equal(scan.nextOffset, null);
});

test("reads consecutive pages including a scan with one download and stops at the end of the document", async () => {
  const { range, calls } = fixture();
  const result = await range({ pageLimit: 5 });
  assert.equal(result.pageCount, 3);
  assert.equal(result.page, 1);
  assert.deepEqual(result.pages.map(p => [p.page, p.status]), [[1, "text"], [2, "text"], [3, "no_text"]]);
  assert.match(result.pages[0].text, /December 9/);
  assert.match(result.pages[1].text, /page two/);
  assert.match(result.pages[2].renderHint ?? "", /renderPage/);
  assert.equal(result.pages[2].text, "");
  assert.ok(result.pages.every(p => p.pageImage === undefined));
  assert.equal(result.nextPage, null);
  assert.equal(result.nextOffset, null);
  assert.deepEqual(calls, { folders: ["Bills"], fetched: [17], downloaded: ["2"] });
});

test("uses one text budget across pages and resumes inside the correct page without skipping text", async () => {
  const { range } = fixture();
  const all = await range({ pageLimit: 3 });
  const firstLength = Array.from(all.pages[0].text).length;
  const first = await range({ pageLimit: 3, offset: firstLength - 2, maxCharacters: 5 });
  assert.deepEqual(first.pages.map(p => p.page), [1, 2]);
  assert.equal(first.pages[0].text, all.pages[0].text.slice(-2));
  assert.equal(first.pages[1].text, all.pages[1].text.slice(0, 3));
  assert.equal(first.nextPage, 2);
  assert.equal(first.nextOffset, 3);
  const rest = await range({ page: first.nextPage, offset: first.nextOffset, pageLimit: 5 });
  assert.deepEqual(rest.pages.map(p => p.page), [2, 3]);
  assert.equal(first.pages[1].text + rest.pages[0].text, all.pages[1].text);
  assert.equal(rest.nextPage, null);
  assert.equal(rest.nextOffset, null);
  const boundary = await range({ pageLimit: 3, maxCharacters: firstLength });
  assert.equal(boundary.pages.length, 1);
  assert.equal(boundary.nextPage, 2);
  assert.equal(boundary.nextOffset, null);
});

test("stops at the requested page limit and returns the final page in a range", async () => {
  const { range } = fixture();
  const first = await range({ pageLimit: 2 });
  assert.deepEqual(first.pages.map(p => p.page), [1, 2]);
  assert.equal(first.nextPage, 3);
  assert.equal(first.nextOffset, null);
  const end = await range({ page: first.nextPage, pageLimit: 2 });
  assert.deepEqual(end.pages.map(p => p.page), [3]);
  assert.equal(end.nextPage, null);
});

test("renders two pages per download with a bounded JPEG attached to each numbered page", async () => {
  const { range, calls } = fixture();
  const result = await range({ page: 2, pageLimit: 2, renderPage: true });
  assert.deepEqual(result.pages.map(p => [p.page, p.status]), [[2, "text"], [3, "no_text"]]);
  for (const page of result.pages) {
    assert.equal(page.pageImage?.mimeType, "image/jpeg");
    const bytes = Buffer.from(page.pageImage.data, "base64");
    assert.deepEqual([...bytes.subarray(0, 2)], [0xff, 0xd8]);
    assert.ok(bytes.length <= 1024 * 1024);
  }
  assert.deepEqual(calls.downloaded, ["2"]);
});

test("downloads the PDF during IMAP and releases the session before parsing begins", async () => {
  const { client, calls } = fixture({ bytes: Buffer.from("%PDF-1.7 invalid document") });
  const lifecycle: string[] = [];
  const imap = Object.assign(client, {
    usable: true,
    async connect() { lifecycle.push("connect"); },
    async logout() { lifecycle.push("logout"); },
    close() { lifecycle.push("close"); },
  });
  const result = runMail("read_pdf_attachment", { ...selection, pageLimit: 2 },
    { YAHOO_EMAIL: "", YAHOO_APP_PASSWORD: "" }, async (_env, operation, readOnly) => {
      assert.equal(readOnly, true);
      const finish = await withImapSession(imap, operation, readOnly);
      assert.deepEqual(lifecycle, ["connect", "logout", "close"]);
      assert.deepEqual(calls.downloaded, ["2"]);
      assert.equal(typeof finish, "function");
      return finish;
    });
  await assert.rejects(result, error => {
    assert.ok(error instanceof MailError);
    assert.match(error.message, /malformed/);
    assert.equal(error.diagnostic?.stage, "processing");
    assert.equal(error.diagnostic.cooldownRecommended, false);
    return true;
  });
  assert.deepEqual(calls.downloaded, ["2"]);
});

test("renders the image-only page on request as a bounded JPEG containing the original image", async () => {
  const { run } = fixture();
  const scan = await run({ page: 3, renderPage: true });
  assert.equal(scan.status, "no_text");
  assert.equal(scan.text, "");
  assert.equal(scan.nextPage, null);
  const jpeg = scan.pageImage;
  assert.ok(jpeg);
  assert.equal(jpeg.mimeType, "image/jpeg");
  const bytes = Buffer.from(jpeg.data, "base64");
  assert.deepEqual([...bytes.subarray(0, 2)], [0xff, 0xd8]);
  assert.ok(bytes.length <= 1024 * 1024);
  const image = await loadImage(bytes);
  assert.ok(image.width > 0 && image.width <= 1600);
  assert.ok(image.height > 0 && image.height <= 1600);
  assert.ok(image.width * image.height <= 2_000_000);
  const canvas = createCanvas(image.width, image.height);
  const ctx = canvas.getContext("2d");
  ctx.drawImage(image, 0, 0);
  // The scan fixture paints a red square at (40,690) on a 600×800 PDF page.
  const x = Math.floor(image.width * 70 / 600), y = Math.floor(image.height * 80 / 800);
  const [red, green, blue] = ctx.getImageData(x, y, 1, 1).data;
  assert.ok(red > 200 && green < 40 && blue < 40, "The decoded preview must preserve the scan's red image");
});

test("scales a large square PDF viewport to fit the rendering pixel budget", async () => {
  const poster = pdf(["0.5 g 0 0 4000 4000 re f"], [4000, 4000]);
  const { run } = fixture({ bytes: poster });
  const { pageImage } = await run({ renderPage: true });
  assert.ok(pageImage);
  const image = await loadImage(Buffer.from(pageImage.data, "base64"));
  assert.equal(image.width, image.height);
  assert.ok(image.width > 0 && image.width <= 1600);
  assert.ok(image.width * image.height <= 2_000_000);
});

test("reports when an embedded image exceeds the decoding limit instead of returning a blank preview", async () => {
  const oversizedImage = "q 10 0 0 10 40 530 cm BI /W 6000 /H 6000 /CS /RGB /BPC 8 /F /AHx ID FF0000> EI Q";
  const { run } = fixture({ bytes: pdf([oversizedImage]) });
  await assert.rejects(run({ renderPage: true }), (error: unknown) =>
    error instanceof MailError && /image.*limit/i.test(error.message));
});

test("can return a rendered page together with its selectable text", async () => {
  const { run } = fixture();
  const result = await run({ renderPage: true, page: 1, maxCharacters: 12 });
  assert.equal(result.status, "text");
  assert.equal(result.text, "Minimum paym");
  assert.equal(result.nextOffset, 12);
  assert.equal(result.pageImage?.mimeType, "image/jpeg");
});

test("accepts single-part PDF mail and a PDF sent as an octet-stream with a .pdf name", async () => {
  for (const root of [part({ part: undefined }), part({type:"application/octet-stream",part:undefined})]) {
    const { run, calls } = fixture({ tree: root });
    assert.match((await run({part:"1"})).text, /Minimum payment due/);
    assert.deepEqual(calls.downloaded, ["1"]);
  }
});

test("reads the advertised nested MIME part using ImapFlow's real base64 decoder", async () => {
  const tree = mixed({ type: "text/plain", part: "1" }, mixed({ type: "text/plain" }, part({ part: undefined })));
  const [attachment] = attachmentInfo(tree).attachments;
  assert.equal(attachment.part, "2.2");
  const mailbox = {
    path: "Bills", uidValidity: 83n,
  };
  const client = {
    mailbox, usable: true, autoidle() {}, _openDownloads: 0,
    async mailboxOpen(path: string, options: {readOnly: boolean}) {
      assert.equal(path, mailbox.path);
      assert.deepEqual(options, {readOnly: true});
      return mailbox;
    },
    async fetchOne(uid: number | string, query: { bodyStructure?: boolean; bodyParts?: unknown[] }, opts: { uid: boolean }) {
      assert.equal(Number(uid), selection.uid);
      assert.equal(opts.uid, true);
      if (query.bodyStructure) return {uid: selection.uid, bodyStructure: tree};
      assert.deepEqual(query.bodyParts, [attachment.part + ".mime", {key: attachment.part, start: 0, maxLength: 65536}]);
      const mimeHeader = "Content-Type: application/pdf\r\nContent-Transfer-Encoding: base64\r\n\r\n";
      return { uid: selection.uid, size: statement.length, bodyParts: new Map([
        [attachment.part + ".mime", Buffer.from(mimeHeader)], [attachment.part, Buffer.from(statement.toString("base64"))],
      ]) };
    },
    download: ImapFlow.prototype.download,
  } as unknown as MailClient;
  const result = await preparePdf("read_pdf_attachment", { ...selection, part: attachment.part })(client);
  assert.ok(!("pages" in result));
  assert.match(result.text, /Minimum payment due:\s*\$94\.00/);
  assert.equal(result.pageCount, 3);
});

test("rejects stale UID validity or a missing message before downloading", async () => {
  const stale = fixture({ validity: 84n });
  await assert.rejects(stale.run(), MailError);
  assert.deepEqual(stale.calls.fetched, []);
  assert.deepEqual(stale.calls.downloaded, []);
  const missing = fixture({ missing: true });
  await assert.rejects(missing.run(), MailError);
  assert.deepEqual(missing.calls.downloaded, []);
  const disappeared = fixture({ vanishedPart: true });
  await assert.rejects(disappeared.run(), MailError);
});

test("rejects MIME parts that are absent, non-PDF, or inside an attached message", async () => {
  const cases: Array<[Part,string]> = [
    [mixed(part()), "3"],
    [mixed(part({ type: "text/plain" })), "2"],
    [mixed(part({type:"application/octet-stream",dispositionParameters:{filename:"archive.bin"}})), "2"],
    [mixed({part:"2",type:"message/rfc822", childNodes:[part({part:"2.1"})]}),"2.1"],
  ];
  for (const [tree, section] of cases) {
    const { run, calls } = fixture({ tree });
    await assert.rejects(run({part:section}), MailError);
    assert.deepEqual(calls.downloaded, []);
  }
});

test("enforces the declared attachment-size limit before transfer and the decoded limit during transfer", async () => {
  const tooLarge = fixture({ tree: mixed(part({ size: 50 * 1024 * 1024, encoding:"8bit" })) });
  await assert.rejects(tooLarge.run(), /size limit|5 MiB/);
  assert.deepEqual(tooLarge.calls.downloaded, []);
  const oversizedStream = fixture({ bytes: Buffer.concat([statement, Buffer.alloc(5 * 1024 * 1024)]) });
  await assert.rejects(oversizedStream.run(), /size limit|5 MiB/);
  assert.deepEqual(oversizedStream.calls.downloaded, ["2"]);
});

test("rejects a corrupt or password-protected PDF, a nonexistent page and a PDF above the page limit", async () => {
  const protectedPdf = Buffer.from(readFileSync(new URL("./fixtures/password-protected-pdf.b64", import.meta.url), "utf8"), "base64");
  await assert.rejects(fixture({ bytes: protectedPdf }).run(), /password|encrypt/i);
  await assert.rejects(fixture({ bytes: Buffer.from("This is not a PDF attachment") }).run(), MailError);
  await assert.rejects(fixture().run({page:4}), MailError);
  await assert.rejects(fixture({bytes:pdf(Array(251).fill("q Q"))}).run(), MailError);
});

test("requires concrete UIDs, attachment sections and bounded reading arguments before mailbox access", () => {
  for (const arg of [
    {uid:0}, {uidValidity:"bad"}, {part:""}, {part:"2.MIME"}, {part:"1:*"},
    {part:"2/1"}, {renderPage:1}, {renderPage:"true"}, {renderPage:null}, {url:"https://example.invalid/text.pdf"}, {page:0}, {pageLimit:0}, {pageLimit:6}, {pageLimit:1.5}, {pageLimit:3, renderPage:true}, {offset:-1}, {maxCharacters:12001},
  ]) {
    assert.throws(() => preparePdf("read_pdf_attachment", { ...selection, ...arg }), MailError);
  }
});
