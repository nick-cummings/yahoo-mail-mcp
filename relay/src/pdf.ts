import { Worker } from "node:worker_threads";
import { pdfPart } from "./attachments.ts";
import { checkKeys, folderName, integer, MailError, MailboxChangedError, MAX_UID, uidValidity, type MailClient } from "./common.ts";

const MAX_FILE_BYTES = 5 * 1024 * 1024;
const MAX_PAGE_CHARACTERS = 200_000;
const MAX_PAGES = 250;

interface PdfOptions {
  page: number;
  pageLimit: number;
  offset: number;
  maxCharacters: number;
  renderPage: boolean;
}

interface PdfContent {
  text: string;
  pageImage?: { mimeType: "image/jpeg"; data: string };
  renderHint?: string;
  status: "text" | "no_text";
}

type PdfResult = (PdfContent | { pages: Array<PdfContent & { page: number }> }) & {
  pageCount: number;
  nextPage: number | null;
  nextOffset: number | null;
};

async function downloadPdf(client: MailClient, uid: number, part: string, size: number | undefined, encoding: string | undefined) {
  // IMAP BODYSTRUCTURE reports transfer-encoded size. An encoded base64 or
  // quoted-printable part can be larger on the wire than the decoded PDF.
  const wireLimit = /^(base64|quoted-printable)$/i.test(encoding ?? "") ? MAX_FILE_BYTES * 4 : MAX_FILE_BYTES;
  if (size !== undefined && size > wireLimit) throw new MailError("PDF attachment exceeds the size limit (5 MiB decoded).");
  const { content } = await client.download(String(uid), part, {
    uid: true, decodeText: false, chunkSize: 65536, maxBytes: MAX_FILE_BYTES + 1,
  });
  if (!content) throw new MailError("Yahoo could not retrieve this PDF attachment.");
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of content) {
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    length += data.byteLength;
    if (length > MAX_FILE_BYTES) throw new MailError("PDF attachment exceeds the 5 MiB decoded size limit.");
    chunks.push(data);
  }
  const bytes = Buffer.concat(chunks, length);
  if (!bytes.subarray(0, 1024).includes(Buffer.from("%PDF-"))) throw new MailError("This attachment does not contain a PDF signature.");
  return Uint8Array.from(bytes);
}

// A time limit on the caller alone cannot interrupt a synchronous PDF parser.
// Run each extraction in a separate, bounded worker with no mailbox credentials.
function extractPages(bytes: Uint8Array<ArrayBuffer>, options: PdfOptions): Promise<PdfResult> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./pdf-worker.mjs", import.meta.url), {
      workerData: { bytes, ...options, maxPages: MAX_PAGES, maxPageCharacters: MAX_PAGE_CHARACTERS },
      transferList: [bytes.buffer], resourceLimits: { maxOldGenerationSizeMb: 128, maxYoungGenerationSizeMb: 16 },
      env: {}, execArgv: [], stdout: true, stderr: true,
    });
    worker.stdout.resume();
    worker.stderr.resume();
    const timer = setTimeout(() => {
      reject(new MailError("The PDF page exceeded the extraction time limit."));
      void worker.terminate();
    }, 10_000);
    worker.once("message", (message: { error: string } | { result: PdfResult }) => {
      clearTimeout(timer);
      if ("error" in message) reject(new MailError(message.error));
      else resolve(message.result);
      void worker.terminate();
    });
    worker.once("error", () => {
      clearTimeout(timer);
      reject(new MailError("The PDF could not be processed within the extraction limits."));
    });
    worker.once("exit", () => {
      clearTimeout(timer);
      reject(new MailError("The PDF reader exited before returning a page."));
    });
  });
}

export function preparePdfDownload(name: string, args: Record<string, unknown>) {
  if (name !== "read_pdf_attachment") throw new MailError("Unknown PDF tool.");
  checkKeys(args, ["folder", "uidValidity", "uid", "part", "page", "pageLimit", "offset", "maxCharacters", "renderPage"]);
  const folder = folderName(args.folder, "INBOX"), validity = uidValidity(args.uidValidity);
  const uid = integer(args.uid, "uid", MAX_UID);
  const part = args.part;
  if (typeof part !== "string" || part.length > 255 || !/^[1-9]\d*(\.[1-9]\d*)*$/.test(part)) {
    throw new MailError("Provide the numeric MIME part from the message's attachment metadata.");
  }
  const { renderPage = false } = args;
  if (typeof renderPage !== "boolean") throw new MailError("renderPage must be a boolean.");
  const page = args.page === undefined ? 1 : integer(args.page, "page", MAX_PAGES);
  const pageLimit = args.pageLimit === undefined ? 1 : integer(args.pageLimit, "pageLimit", renderPage ? 2 : 5);
  const offset = args.offset === undefined || args.offset === 0 ? 0 : integer(args.offset, "offset", MAX_PAGE_CHARACTERS);
  const maxCharacters = args.maxCharacters === undefined ? 6000 : integer(args.maxCharacters, "maxCharacters", 12000);
  return async (client: MailClient) => {
    const mailbox = await client.mailboxOpen(folder, { readOnly: true });
    if (String(mailbox.uidValidity) !== validity) throw new MailboxChangedError("Folder UID validity changed. Search again before reading the attachment.");
    const message = await client.fetchOne(uid, { uid: true, bodyStructure: true }, { uid: true });
    if (!message || message.uid !== uid) throw new MailError("This message is no longer available in the selected folder.");
    const file = pdfPart(message.bodyStructure, part);
    if (!file) throw new MailError("This MIME part is not a PDF attachment of the selected message.");
    const bytes = await downloadPdf(client, uid, part, file.node.size, file.node.encoding);
    const identity = { folder, uidValidity: validity, uid, part, name: file.name, page };
    return async () => ({
      ...identity, ...await extractPages(bytes, { page, pageLimit, offset, maxCharacters, renderPage }),
    });
  };
}

export function preparePdf(name: string, args: Record<string, unknown>) {
  const download = preparePdfDownload(name, args);
  return async (client: MailClient) => {
    const finish = await download(client);
    return finish();
  };
}
