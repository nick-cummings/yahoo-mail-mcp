import { unconfirmedWriteDiagnostic } from "./diagnose.ts";
import { randomUUID } from "node:crypto";
import { domainToASCII } from "node:url";
import type { MessageAddressObject, MessageStructureObject } from "imapflow";
import { attachmentInfo, isAttachment } from "./attachments.ts";
import { readHtmlSource } from "./html-source.ts";
import { MAX_BODY_OFFSET } from "../../shared/message-tools.ts";
import { compile } from "html-to-text";
import MailComposer from "nodemailer/lib/mail-composer/index.js";
import {
  checkKeys, folderName, integer, MailError, MailboxChangedError, safeText, selectedUids, toIso, uidValidity, MAX_UID, type MailClient,
} from "./common.ts";

type Environment = { YAHOO_EMAIL: string; YAHOO_APP_PASSWORD: string };
const PLAIN_BYTES = 128 * 1024;
const SINGLE_HTML_BYTES = 4 * 1024 * 1024;
const BULK_HTML_BYTES = 512 * 1024;
const MAX_PARTS = 8;

type BodyFormat = "plain" | "html";
type BodyPreference = BodyFormat | "auto";

const renderHtml = compile({
  wordwrap: false,
  selectors: [
    { selector: "img", format: "skip" },
    { selector: "a", options: { ignoreHref: true } },
    { selector: "tr", format: "block", options: { leadingLineBreaks: 1, trailingLineBreaks: 1 } },
    // Mail often wraps real tables inside single-cell layout tables. Emit boundaries
    // between adjacent cells without allocating a grid or trusting row/column spans.
    ...["td + td", "th + td", "td + th", "th + th"].map(selector =>
      ({ selector, format: "inlineSurround", options: { prefix: " | " } })),
    ...["td > div", "td > p", "th > div", "th > p"].map(selector =>
      ({ selector, format: "inlineSurround", options: { suffix: " " } })),
  ],
});

function htmlToText(html: string) {
  // Marketing and billing templates use empty table rows as visual spacers.
  // Keep empty columns within a data row, but omit lines made solely of separators.
  return renderHtml(html)
    .replace(/^[^\S\n]*\|(?:[^\S\n]|\|)*$/gm, "")
    .replace(/\n(?:[^\S\n]*\n){2,}/g, "\n\n")
    .trim();
}

// Track the offered formats while picking one branch of each multipart/alternative.
// Inline fragments of multipart/mixed can be independent parts of the same message.
function bodyParts(node: MessageStructureObject | undefined, preference: BodyPreference,
  available: Set<BodyFormat>): MessageStructureObject[] {
  if (!node || isAttachment(node)) return [];
  const type = node.type.toLowerCase();
  if (type === "text/plain" || type === "text/html") {
    const format = type === "text/plain" ? "plain" : "html";
    available.add(format);
    return preference === "auto" || preference === format ? [node] : [];
  }
  if (!type.startsWith("multipart/")) return [];
  const children = node.childNodes ?? [];
  if (type === "multipart/related") {
    const id = node.parameters?.start;
    return bodyParts(children.find(child => id && child.id === id) ?? children[0], preference, available);
  }
  const branches = children.map(child => bodyParts(child, preference, available));
  if (type !== "multipart/alternative") return branches.flat();
  if (preference === "auto") {
    const plain = branches.find(parts => parts.some(part => part.type.toLowerCase() === "text/plain"));
    if (plain) return plain;
  }
  return branches.find(parts => parts.length) ?? [];
}

type SourceStatus = Awaited<ReturnType<typeof readHtmlSource>>["status"] | "part_limit" | "text_limit";

async function plainSource(client:MailClient, uid:number, part:MessageStructureObject, budget:number) {
  const { content } = await client.download(String(uid),part.part || "1",{
    uid:true,decodeText:true,chunkSize:16384,maxBytes:budget + 1,
  });
  if (!content) return {text:"",decodedBytes:0,status:"unavailable" as const};
  const chunks:Buffer[] = [];
  let bytes = 0;
  for await (const chunk of content) {
    const buffer = Buffer.from(chunk);
    const count = Math.min(buffer.length,budget - bytes);
    chunks.push(buffer.subarray(0,count));
    bytes += count;
    if (count < buffer.length) return {text:Buffer.concat(chunks,bytes).toString("utf8"),decodedBytes:bytes,status:"source_limit" as const};
  }
  return {text:Buffer.concat(chunks,bytes).toString("utf8"),decodedBytes:bytes,status:"complete" as const};
}

async function inlineBody(client: MailClient, uid: number, structure: MessageStructureObject | undefined,
  preference: BodyPreference, single:boolean) {
  const available = new Set<BodyFormat>();
  const parts = bodyParts(structure, preference, available);
  const rendered = new Set<BodyFormat>();
  const fragments: string[] = [];
  const htmlSourceParts = [];
  let remaining = single ? SINGLE_HTML_BYTES : BULK_HTML_BYTES;
  let plainRemaining = PLAIN_BYTES;
  let sourceStatus:SourceStatus = structure ? "complete" : "unavailable";
  for (const part of parts.slice(0,MAX_PARTS)) {
    const format = part.type.toLowerCase() === "text/html" ? "html" : "plain";
    const budget = format === "html" ? remaining : Math.min(remaining,plainRemaining);
    if (!budget) { sourceStatus = "source_limit"; break; }
    let source;
    if (format === "html") {
      source = await readHtmlSource(client,uid,part,part === structure,budget);
      htmlSourceParts.push({part:part.part || "1", status:source.status,
        expectedEncodedBytes:source.expectedWireBytes,receivedEncodedBytes:source.receivedWireBytes});
    } else {
      source = await plainSource(client,uid,part,budget);
      plainRemaining -= source.decodedBytes;
    }
    remaining -= source.decodedBytes;
    if (source.status !== "unavailable") {
      rendered.add(format);
      fragments.push(format === "html" ? htmlToText(source.text) : source.text);
    }
    if (source.status !== "complete") {
      sourceStatus = source.status;
      // An absent inline section can have readable siblings in multipart/mixed.
      if (source.status !== "unavailable") break;
    }
  }
  if (sourceStatus === "complete" && parts.length > MAX_PARTS) sourceStatus = "part_limit";
  return {
    text: fragments.join("\n\n").replace(/\r\n?/g, "\n").replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, ""),
    sourceStatus, htmlSourceParts,
    availableBodyFormats: [...available].sort(),
    bodyFormat: rendered.size > 1 ? "mixed" : [...rendered][0] ?? null,
    bodyStatus: sourceStatus === "unavailable" ? "unavailable" : parts.length ? "available" :
      available.size ? "format_unavailable" : "no_inline_text",
  };
}

// Offset and length count Unicode code points. Keep only the requested slice
// in memory even when several megabytes of HTML produce readable text.
function bodyPage(text: string, offset: number, limit: number) {
  let index = 0;
  let position = 0;
  let start = text.length;
  const last = Math.min(offset + limit, MAX_BODY_OFFSET);
  while (index < text.length && position < last) {
    if (position === offset) start = index;
    index += text.codePointAt(index)! > 0xffff ? 2 : 1;
    position++;
  }
  const more = index < text.length;
  return {
    body: text.slice(start, index),
    nextOffset: more && position < MAX_BODY_OFFSET ? position : null,
    textLimit: more && position === MAX_BODY_OFFSET,
  };
}

function readHint(status:SourceStatus,single:boolean,hasHtml:boolean) {
  switch (status) {
    case "complete": return undefined;
    case "incomplete_fetch": return "Yahoo returned only part of the selected body. Retry read_mail at offset 0 with the same bodyFormat.";
    case "unavailable": return "Yahoo did not return the selected body. Refresh the message selection and retry the read.";
    case "source_limit": return !single && hasHtml
      ? "The bulk HTML preview reached its source limit. Use read_mail with the same bodyFormat at offset 0 for a larger read."
      : "The selected body exceeds the reader’s source limit. Open the original message for the rest.";
    default: return "The selected body exceeds the reader’s limit. Open the original message for the rest.";
  }
}

function headers(addresses?: MessageAddressObject[]) {
  return (addresses ?? []).slice(0, 50).map(entry => ({
    name: safeText(entry.name, 100), address: safeText(entry.address, 254),
  }));
}

function prepareRead(name: string, args: Record<string, unknown>) {
  const single = name === "read_mail";
  checkKeys(args, ["folder", "uidValidity", "maxCharacters", "bodyFormat", ...(single ? ["uid", "offset"] : ["uids"])]);
  const uids = single ? [integer(args.uid, "uid", MAX_UID)] : selectedUids(args, 10);
  const { bodyFormat = "auto" } = args;
  if (bodyFormat !== "auto" && bodyFormat !== "plain" && bodyFormat !== "html") {
    throw new MailError("bodyFormat must be auto, plain, or html.");
  }
  const path = folderName(args.folder, "INBOX");
  const validity = uidValidity(args.uidValidity);
  const limit = args.maxCharacters === undefined ? (single ? 8000 : 3000) :
    integer(args.maxCharacters, "maxCharacters", single ? 20000 : 6000);
  const offset = args.offset === undefined || args.offset === 0 ? 0 : integer(args.offset, "offset", MAX_BODY_OFFSET);
  return async (client: MailClient) => {
    const box = await client.mailboxOpen(path, { readOnly: true });
    if (String(box.uidValidity) !== validity) throw new MailboxChangedError("The folder's UID validity changed. Search it again before reading.");
    const rows = await client.fetchAll(uids, { uid: true, envelope: true, flags: true, internalDate: true, bodyStructure: true }, { uid: true });
    const byUid = new Map(rows.map(row => [row.uid, row]));
    const missingUids: number[] = [];
    const messages = [];
    for (const uid of uids) {
      const row = byUid.get(uid);
      if (!row) { missingUids.push(uid); continue; }
      const { text, sourceStatus:fetchStatus, ...bodyInfo } = await inlineBody(client, uid, row.bodyStructure, bodyFormat, single);
      const {body,nextOffset,textLimit} = bodyPage(text,offset,limit);
      const sourceStatus = textLimit && fetchStatus === "complete" ? "text_limit" : fetchStatus;
      messages.push({
        uid, subject: safeText(row.envelope?.subject, 500), from: headers(row.envelope?.from),
        to: headers(row.envelope?.to), cc: headers(row.envelope?.cc), bcc: headers(row.envelope?.bcc),
        date: toIso(row.envelope?.date), receivedAt: toIso(row.internalDate),
        flags: [...(row.flags ?? [])].slice(0, 50).map(flag => safeText(flag, 100)),
        ...attachmentInfo(row.bodyStructure),
        body, ...bodyInfo, nextOffset, sourceStatus, sourceTruncated:sourceStatus !== "complete",
        bodyReadHint:readHint(sourceStatus,single,bodyInfo.htmlSourceParts.length > 0),
      });
    }
    return { folder: path, uidValidity: validity, messages, missingUids };
  };
}

function emailAddress(value: unknown): string {
  if (typeof value !== "string" || value.length > 254 || /[\s\x00-\x1f\x7f]/u.test(value)) throw new MailError("Provide individual email addresses.");
  const [local, domain, extra] = value.split("@");
  // Accept dot-atoms and internationalized DNS names. Reject address lists and display-name syntax.
  if (!domain || extra !== undefined || local.length > 64 || !/^[a-z\d!#$%&'*+/=?^_{}|~\x60-]+(?:\.[a-z\d!#$%&'*+/=?^_{}|~\x60-]+)*$/i.test(local) ||
      !/^[\p{L}\p{N}\p{M}.-]+$/u.test(domain)) throw new MailError("Provide individual email addresses.");
  const ascii = domainToASCII(domain);
  const labels = ascii.split(".");
  if (labels.length < 2 || labels.some(label => !/^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/i.test(label)) ||
      local.length + ascii.length + 1 > 254) throw new MailError("Provide individual email addresses.");
  return local + "@" + ascii;
}

function recipients(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 50) throw new MailError("Use an array of up to 50 individual addresses.");
  return value.map(emailAddress);
}

function prepareDraft(args: Record<string, unknown>) {
  checkKeys(args, ["to", "cc", "bcc", "subject", "body"]);
  const to = recipients(args.to), cc = recipients(args.cc), bcc = recipients(args.bcc);
  if (to.length + cc.length + bcc.length > 50) throw new MailError("A draft may contain at most 50 recipients.");
  const { body, subject = "" } = args;
  if (typeof subject !== "string" || subject.length > 500 || /[\x00-\x1f\x7f\u2028\u2029]/.test(subject))
    throw new MailError("The subject must be a single line of at most 500 characters.");
  if (typeof body !== "string" || Buffer.byteLength(body) > 20000 || body.includes("\0") || (!body.trim() && !subject.trim()))
    throw new MailError("Provide draft text (up to 20,000 UTF-8 bytes) or a subject with an empty body.");
  return async (client: MailClient, env: Environment) => {
    const from = emailAddress(env.YAHOO_EMAIL);
    const boxes = (await client.list()).filter(box => box.flags.has("\\Drafts") && !box.flags.has("\\Noselect") &&
      box.path.toUpperCase() !== "INBOX");
    if (boxes.length !== 1) throw new MailError("Yahoo did not identify a unique selectable Drafts folder.");
    const folder = boxes[0].path;
    const messageId = "<" + randomUUID() + "@" + from.split("@")[1] + ">";
    const message = new MailComposer({
      from, to, cc, bcc, subject, text: body, messageId, disableFileAccess: true, disableUrlAccess: true,
    }).compile();
    message.keepBcc = true;
    const source = await message.build();
    let cause: unknown;
    const result = await client.append(folder, source, ["\\Draft"]).catch(error => {
      cause = error;
      return false as const;
    });
    if (!result) throw new MailError("Draft save unconfirmed. Check your Drafts for Message-ID " + messageId + " before retrying.", unconfirmedWriteDiagnostic(cause));
    return { folder, saved: true, messageId, uid: result.uid ?? null, uidValidity: result.uidValidity?.toString() ?? null };
  };
}

export function prepareMessage(name: string, args: Record<string, unknown>) {
  if (name === "draft_email") return prepareDraft(args);
  if (name === "read_mail" || name === "bulk_read_mail") return prepareRead(name, args);
  throw new MailError("Unknown message tool.");
}
