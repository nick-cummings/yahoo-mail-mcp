import { randomUUID } from "node:crypto";
import { domainToASCII } from "node:url";
import type { MessageAddressObject, MessageStructureObject } from "imapflow";
import { compile } from "html-to-text";
import MailComposer from "nodemailer/lib/mail-composer/index.js";
import {
  checkKeys, folderName, integer, MailError, safeText, selectedUids, toIso, uidValidity, MAX_UID, type MailClient,
} from "./common.ts";

type Environment = { YAHOO_EMAIL: string; YAHOO_APP_PASSWORD: string };
const SOURCE_BYTES = 128 * 1024;
const MAX_PARTS = 8;

function fileName(part: MessageStructureObject) {
  return part.dispositionParameters?.filename || part.parameters?.name;
}

function isAttachment(part: MessageStructureObject) {
  return part.disposition?.toLowerCase() === "attachment" || Boolean(fileName(part));
}

// Keep metadata for files and embedded messages; never traverse the contents of an attached message.
function attachmentInfo(root: MessageStructureObject | undefined) {
  const attachments = [];
  const pending = root ? [root] : [];
  while (pending.length) {
    const part = pending.pop()!;
    const type = part.type.toLowerCase();
    if (isAttachment(part) || (!type.startsWith("multipart/") && !type.startsWith("text/"))) {
      if (attachments.length === 20) return { attachments, attachmentsTruncated: true };
      attachments.push({ name: safeText(fileName(part), 200), type: safeText(type, 100), sizeBytes: part.size ?? null });
    } else if (part.childNodes) {
      for (let i = part.childNodes.length - 1; i >= 0; i--) pending.push(part.childNodes[i]);
    }
  }
  return { attachments, attachmentsTruncated: false };
}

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

async function inlineBody(client: MailClient, uid: number, structure: MessageStructureObject | undefined,
  preference: BodyPreference) {
  const available = new Set<BodyFormat>();
  const parts = bodyParts(structure, preference, available);
  const rendered = new Set<BodyFormat>();
  const fragments: string[] = [];
  let remaining = SOURCE_BYTES;
  let sourceTruncated = parts.length > MAX_PARTS;
  let unavailable = !structure;
  for (const part of parts.slice(0, MAX_PARTS)) {
    if (!remaining) { sourceTruncated = true; break; }
    // ImapFlow uses BODY.PEEK for partial sections and decodes transfer encoding and charset.
    const { content } = await client.download(String(uid), part.part || "1", {
      uid: true, decodeText: true, chunkSize: 16384, maxBytes: remaining + 1,
    });
    if (!content) { unavailable = true; continue; }
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of content) {
      const buffer = Buffer.from(chunk);
      const available = remaining - bytes;
      if (buffer.length > available) sourceTruncated = true;
      chunks.push(buffer.subarray(0, available));
      bytes += Math.min(buffer.length, available);
      if (bytes === remaining && sourceTruncated) break;
    }
    remaining -= bytes;
    const text = Buffer.concat(chunks, bytes).toString("utf8");
    const format = part.type.toLowerCase() === "text/plain" ? "plain" : "html";
    rendered.add(format);
    fragments.push(format === "plain" ? text : htmlToText(text));
  }
  return {
    text: fragments.join("\n\n").replace(/\r\n?/g, "\n").replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, ""),
    sourceTruncated,
    availableBodyFormats: [...available].sort(),
    bodyFormat: rendered.size > 1 ? "mixed" : [...rendered][0] ?? null,
    bodyStatus: unavailable ? "unavailable" : parts.length ? "available" :
      available.size ? "format_unavailable" : "no_inline_text",
  };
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
  const offset = args.offset === undefined || args.offset === 0 ? 0 : integer(args.offset, "offset", SOURCE_BYTES);
  return async (client: MailClient) => {
    const box = await client.mailboxOpen(path, { readOnly: true });
    if (String(box.uidValidity) !== validity) throw new MailError("The folder's UID validity changed. Search it again before reading.");
    const rows = await client.fetchAll(uids, { uid: true, envelope: true, flags: true, internalDate: true, bodyStructure: true }, { uid: true });
    const byUid = new Map(rows.map(row => [row.uid, row]));
    const missingUids: number[] = [];
    const messages = [];
    for (const uid of uids) {
      const row = byUid.get(uid);
      if (!row) { missingUids.push(uid); continue; }
      const { text, sourceTruncated, ...bodyInfo } = await inlineBody(client, uid, row.bodyStructure, bodyFormat);
      // Count Unicode code points so split pages preserve non-BMP characters.
      const chars = Array.from(text);
      const previewLength = Math.min(SOURCE_BYTES, chars.length);
      const end = Math.min(previewLength, offset + limit);
      messages.push({
        uid, subject: safeText(row.envelope?.subject, 500), from: headers(row.envelope?.from),
        to: headers(row.envelope?.to), cc: headers(row.envelope?.cc), bcc: headers(row.envelope?.bcc),
        date: toIso(row.envelope?.date), receivedAt: toIso(row.internalDate),
        flags: [...(row.flags ?? [])].slice(0, 50).map(flag => safeText(flag, 100)),
        ...attachmentInfo(row.bodyStructure),
        body: chars.slice(offset, end).join(""), ...bodyInfo, nextOffset: end < previewLength ? end : null,
        sourceTruncated: sourceTruncated || previewLength < chars.length,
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
    const result = await client.append(folder, source, ["\\Draft"]).catch(() => false as const);
    if (!result) throw new MailError("Draft save unconfirmed. Check your Drafts for Message-ID " + messageId + " before retrying.");
    return { folder, saved: true, messageId, uid: result.uid ?? null, uidValidity: result.uidValidity?.toString() ?? null };
  };
}

export function prepareMessage(name: string, args: Record<string, unknown>) {
  if (name === "draft_email") return prepareDraft(args);
  if (name === "read_mail" || name === "bulk_read_mail") return prepareRead(name, args);
  throw new MailError("Unknown message tool.");
}
