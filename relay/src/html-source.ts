import type { FetchMessageObject, MessageStructureObject } from "imapflow";
import { decode as decodeQuotedPrintable } from "libqp";
import type { MailClient } from "./common.ts";

const RANGE_BYTES = 256 * 1024;
const MAX_WIRE_BYTES = 8 * 1024 * 1024;
const MAX_WHOLE_SECTION = 512 * 1024;
const MAX_RANGES = 32;

type SourceStatus = "complete" | "source_limit" | "incomplete_fetch" | "unavailable";
interface HtmlSource {
  text: string;
  decodedBytes: number;
  status: SourceStatus;
  expectedWireBytes: number | null;
  receivedWireBytes: number;
}

// ImapFlow records the IMAP <origin> on its runtime FETCH result but omits it
// from the public TypeScript type. A partial with no origin is ambiguous after
// the initial request: a server might have returned the start of the part again.
type SectionResponse = FetchMessageObject & { partialOrigins?: Map<string, number> };

function section(row: SectionResponse | false, uid: number, key: string) {
  if (!row || row.uid !== uid || row.binaryParts?.has(key)) return null;
  const data = row.bodyParts?.get(key);
  return Buffer.isBuffer(data) ? { data, origin: row.partialOrigins?.get(key) } : null;
}

function decode(wire: Buffer, part: MessageStructureObject, byteBudget: number, status: SourceStatus) {
  let bytes = wire;
  const encoding = part.encoding?.trim().toLowerCase();
  if (encoding === "base64") bytes = Buffer.from(wire.toString("latin1"), "base64");
  if (encoding === "quoted-printable") {
    // A partial trailing escape can be decoded only after the next octets arrive.
    if (status !== "complete") {
      const tail = wire.subarray(-2).toString("latin1").match(/=(?:[a-fA-F0-9]|\r)?$/);
      if (tail) bytes = wire.subarray(0, wire.length - tail[0].length);
    }
    bytes = decodeQuotedPrintable(bytes);
  }
  let decoder: TextDecoder;
  try {
    decoder = new TextDecoder(part.parameters?.charset || "utf-8");
  } catch {
    // Preserve valid UTF-8 when a sender declares an unknown charset, as the
    // previous IMAP text download did when it could not construct a decoder.
    decoder = new TextDecoder("utf-8");
  }
  const text = decoder.decode(bytes, {stream: status !== "complete"});
  const length = Buffer.byteLength(text);
  if (length <= byteBudget) return {text, decodedBytes:length, status};
  const prefix = Buffer.from(text).subarray(0, byteBudget);
  const bounded = new TextDecoder().decode(prefix, {stream:true});
  return {text:bounded, decodedBytes:Buffer.byteLength(bounded), status:"source_limit" as const};
}

export async function readHtmlSource(client: MailClient, uid: number, part: MessageStructureObject,
  singleRoot: boolean, byteBudget: number): Promise<HtmlSource> {
  const expected = typeof part.size === "number" && Number.isSafeInteger(part.size) && part.size >= 0 ? part.size : null;
  const key = singleRoot ? "text" : part.part || "1";
  const options = { uid:true, binary:false };
  // BODYSTRUCTURE measures transfer-encoded bytes. Quoted-printable and charset
  // conversion can produce a much smaller decoded part. Bound both separately.
  const wireLimit = Math.min(MAX_WIRE_BYTES, 4 * byteBudget + 4096);
  let chunks: Buffer[] = [];
  let received = 0;
  let status: SourceStatus = "incomplete_fetch";
  for (let request = 0; request < MAX_RANGES; request++) {
    const remaining = Math.min(wireLimit - received, expected === null ? Infinity : expected - received);
    // With unknown size, a correctly positioned, explicit empty section is EOF.
    // Ask for a single sentinel byte when the budget itself is reached.
    const size = Math.max(1, Math.min(RANGE_BYTES, remaining));
    const row = await client.fetchOne(String(uid), {uid:true, bodyParts:[{key, start:received, maxLength:size}]}, options);
    const result = section(row, uid, key);
    if (!row && received === 0) status = "unavailable";
    if (!result || (result.origin !== received && !(received === 0 && result.origin === undefined))) break;
    if (expected !== null && received + result.data.length > expected) break;
    if (!result.data.length) {
      if (expected === received || (expected === null && result.origin === received)) status = "complete";
      break;
    }
    const available = wireLimit - received;
    const length = Math.min(result.data.length, available);
    chunks.push(result.data.subarray(0, length));
    received += length;
    if (expected === received) { status = "complete"; break; }
    if (length < result.data.length || (received === wireLimit && expected !== null)) { status = "source_limit"; break; }
  }
  if ((status === "unavailable" || status === "incomplete_fetch") && expected !== null &&
      expected <= Math.min(MAX_WHOLE_SECTION, wireLimit)) {
    // Some Yahoo responses omit partial origins or stop returning data early.
    // An un-ranged read of a known small section gives independent size/UID
    // evidence. Replace the accumulated bytes; never append a full reply.
    const row = await client.fetchOne(String(uid), {uid:true, bodyParts:[key]}, options);
    const whole = section(row, uid, key);
    if (whole && (whole.origin === undefined || whole.origin === 0) && whole.data.length === expected) {
      chunks = [whole.data];
      received = expected;
      status = "complete";
    }
  }
  return {...decode(Buffer.concat(chunks, received), part, byteBudget, status),
    expectedWireBytes:expected, receivedWireBytes:received};
}
