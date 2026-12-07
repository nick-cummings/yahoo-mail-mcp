import { createHash } from "node:crypto";
import type { FetchMessageObject, SearchObject } from "imapflow";
import { checkKeys, folderName, integer, MailError, MailboxChangedError, MAX_UID, safeText, searchUids, toIso, uidValidity, type MailClient } from "./common.ts";

import { selectable } from "./organize.ts";

const WINDOW = 10_000;
const WINDOWS_PER_PAGE = 4;
const SORT_LIMIT = 1_000;
const recipientFields = ["to", "cc", "bcc"] as const;
const headerFields = { uid: true, envelope: true, internalDate: true, flags: true, size: true };
const textFields = ["from", "to", "cc", "bcc", "subject", "body", "recipient", "keyword"] as const;
const filterKeys = [...textFields, "seen", "unread", "flagged", "since", "before", "limit"];
type Mailbox = Awaited<ReturnType<MailClient["mailboxOpen"]>>;
type SortBy = "date" | "sender" | "subject" | "size";
type Direction = "asc" | "desc";
type PageRequest = { folder: string; filter: SearchObject; limit: number; beforeUid?: number; expectedValidity?: string };

function textFilter(value: unknown, name: string) {
  if (typeof value !== "string" || !value.trim() || value.length > 200 || /[\x00-\x1f\x7f-\x9f]/.test(value)) {
    throw new MailError(name + " must contain 1 to 200 characters of text.");
  }
  return value.trim();
}

function dateFilter(value: unknown, name: string) {
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const date = new Date(value + "T00:00:00.000Z");
    if (Number.isFinite(date.valueOf()) && date.toISOString().slice(0, 10) === value) return date;
  }
  throw new MailError(name + " must be a valid YYYY-MM-DD date.");
}

function parseFilters(args: Record<string, unknown>) {
  const filter: SearchObject = {};
  for (const key of textFields) {
    if (args[key] === undefined) continue;
    const value = textFilter(args[key], key);
    if (key === "recipient") filter.or = [{ to: value }, { cc: value }, { bcc: value }];
    else if (key === "keyword") filter.text = value;
    else filter[key] = value;
  }
  for (const key of ["seen", "unread", "flagged"] as const) {
    const value = args[key];
    if (value === undefined) continue;
    if (typeof value !== "boolean") throw new MailError(key + " must be a boolean.");
    if (key === "unread") {
      if (filter.seen === value) throw new MailError("seen and unread must be opposites when both are provided.");
      filter.seen = !value;
    } else filter[key] = value;
  }
  if (args.since !== undefined) filter.since = dateFilter(args.since, "since");
  if (args.before !== undefined) filter.before = dateFilter(args.before, "before");
  if (filter.since && filter.before && filter.since >= filter.before) throw new MailError("before must be later than since.");
  return filter;
}

function header(row: FetchMessageObject) {
  const addresses = (field: "to" | "cc" | "bcc") =>
    (row.envelope?.[field] ?? []).slice(0, 10).map(recipient => safeText(recipient.address, 320));
  return {
    uid: row.uid,
    from: safeText(row.envelope?.from?.[0]?.address, 320),
    senderName: safeText(row.envelope?.from?.[0]?.name, 100),
    to: addresses("to"), cc: addresses("cc"), bcc: addresses("bcc"),
    recipientsTruncated: recipientFields.some(field => (row.envelope?.[field]?.length ?? 0) > 10),
    subject: safeText(row.envelope?.subject, 200),
    date: toIso(row.internalDate), size: row.size ?? null,
    seen: row.flags?.has("\\Seen") ?? null, flagged: row.flags?.has("\\Flagged") ?? null,
  };
}

function senderSummary(messages: ReturnType<typeof header>[]) {
  const senders = new Map<string, { from: string; count: number; exampleSubjects: string[] }>();
  for (const message of messages) {
    const key = message.from.toLowerCase();
    const entry = senders.get(key) ?? { from: message.from, count: 0, exampleSubjects: [] };
    entry.count++;
    if (entry.exampleSubjects.length < 2 && !entry.exampleSubjects.includes(message.subject)) {
      entry.exampleSubjects.push(message.subject);
    }
    senders.set(key, entry);
  }
  return [...senders.values()].sort((a, b) => b.count - a.count || a.from.localeCompare(b.from));
}

async function readWindow(client: MailClient, request: PageRequest) {
  const mailbox = await client.mailboxOpen(request.folder, { readOnly: true });
  if (request.expectedValidity !== undefined && String(mailbox.uidValidity) !== request.expectedValidity) {
    throw new MailboxChangedError("The folder UID validity changed. Restart from the first page with the same filters.");
  }
  const high = Math.min(MAX_UID, mailbox.uidNext - 1, (request.beforeUid ?? MAX_UID + 1) - 1);
  // Sequence 1 is the oldest message Yahoo makes visible via IMAP.
  const oldest = mailbox.exists ? await client.fetchOne(1, { uid: true }) : false;
  if (mailbox.exists && !oldest) throw new MailError("Yahoo could not establish the start of the visible folder. Retry the search.");
  const oldestVisibleUid = oldest ? oldest.uid : null;
  const low = Math.max(oldestVisibleUid ?? 1, high - WINDOW + 1);
  const canScan = oldestVisibleUid !== null && high >= low;
  const matching = canScan
    ? (await searchUids(client, { ...request.filter, uid: low + ":" + high })).sort((a, b) => b - a)
    : [];
  const page = matching.slice(0, request.limit);
  let nextBeforeUid: number | null = null;
  if (matching.length > page.length) nextBeforeUid = page[page.length - 1];
  else if (canScan && low > oldestVisibleUid) nextBeforeUid = low;
  const rows = page.length ? await client.fetchAll(page, headerFields, { uid: true }) : [];
  const messages = rows.map(header).sort((a, b) => b.uid - a.uid);
  const details = {
    folder: request.folder, uidValidity: String(mailbox.uidValidity), scannedUidRange: canScan ? { low, high } : null,
    nextBeforeUid, messagesOnPage: messages.length, visibility: "Yahoo IMAP-visible " + request.folder,
    visibleFolderSize: mailbox.exists, ...(request.folder === "INBOX" && { visibleInboxSize: mailbox.exists }), oldestVisibleUid,
  };
  return { ...details, messages };
}

async function readPage(client: MailClient, request: PageRequest, summary: boolean) {
  const page = await readWindow(client, request);
  if (!summary) return page;
  const { messages, ...details } = page;
  return { ...details, countScope: "this page", senders: senderSummary(messages) };
}

type FolderCursor = { query: string; scope: string; index: number; beforeUid: number | null; validity: string | null };

function folderCursor(value: unknown, query: string): FolderCursor | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "string" && value.length <= 512 && /^[A-Za-z0-9_-]+$/.test(value)) {
    try {
      const cursor = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
      const inFolder = Number.isInteger(cursor.beforeUid) && cursor.beforeUid > 0 && cursor.beforeUid <= MAX_UID &&
        typeof cursor.validity === "string" && /^[1-9]\d{0,9}$/.test(cursor.validity) && Number(cursor.validity) <= MAX_UID;
      if (cursor.query === query && typeof cursor.scope === "string" && /^[A-Za-z0-9_-]{43}$/.test(cursor.scope) &&
          Number.isSafeInteger(cursor.index) && cursor.index >= 0 &&
          (inFolder || (cursor.beforeUid === null && cursor.validity === null))) return cursor;
    } catch { /* malformed cursor */ }
  }
  throw new MailError("Invalid cross-folder cursor for these folders or filters. Restart the search.");
}

async function allFolders(client: MailClient) {
  const folders = (await client.list()).filter(selectable).map(entry =>
    entry.path.toUpperCase() === "INBOX" ? "INBOX" : entry.path);
  const paths = [...new Set(folders)].sort();
  const inbox = paths.indexOf("INBOX");
  if (inbox > 0) paths.unshift(...paths.splice(inbox, 1));
  return paths;
}

function prepareFolderSearch(args: Record<string, unknown>) {
  checkKeys(args, [...filterKeys, "folders", "cursor"]);
  let folders: string[] | undefined;
  if (args.folders !== undefined) {
    if (!Array.isArray(args.folders) || !args.folders.length || args.folders.length > 50) {
      throw new MailError("Provide 1 to 50 distinct folder paths or omit folders to search all selectable folders.");
    }
    folders = args.folders.map(path => folderName(path));
    if (new Set(folders).size !== folders.length) throw new MailError("Folder paths must be unique.");
  }
  const filter = parseFilters(args);
  const limit = args.limit === undefined ? 50 : integer(args.limit, "limit", 100);
  const query = createHash("sha256").update(JSON.stringify({ folders, filter })).digest("base64url");
  const cursor = folderCursor(args.cursor, query);

  return async (client: MailClient) => {
    const available = await allFolders(client);
    if (folders) {
      const names = new Set(available);
      const missing = folders.find(path => !names.has(path));
      if (missing !== undefined) throw new MailError("Folder " + JSON.stringify(missing) +
        " is missing or cannot be selected. Check list_folders and restart the search.");
    }
    const paths = folders ?? available;
    const scope = createHash("sha256").update(JSON.stringify(paths)).digest("base64url");
    if (cursor && (cursor.scope !== scope || cursor.index >= paths.length)) {
      throw new MailboxChangedError("The folder list changed or this cursor is invalid. Restart the cross-folder search.");
    }
    let index = cursor?.index ?? 0;
    let beforeUid = cursor?.beforeUid ?? null;
    let validity = cursor?.validity ?? null;
    const messages = [];
    const searchedWindows = [];
    // A single search may traverse several folders or several sparse ranges in a
    // large folder. Always advance the cursor, even when no messages match a range.
    while (index < paths.length && searchedWindows.length < WINDOWS_PER_PAGE && messages.length < limit) {
      const folder = paths[index];
      const page = await readWindow(client, { folder, filter, limit: limit - messages.length,
        beforeUid: beforeUid ?? undefined, expectedValidity: validity ?? undefined });
      for (const row of page.messages) messages.push({ folder, uidValidity: page.uidValidity, ...row });
      searchedWindows.push({ folder, uidValidity: page.uidValidity, scannedUidRange: page.scannedUidRange,
        messagesReturned: page.messages.length, folderComplete: page.nextBeforeUid === null });
      beforeUid = page.nextBeforeUid;
      validity = beforeUid === null ? null : page.uidValidity;
      if (beforeUid === null) index++;
    }
    const complete = index === paths.length;
    const nextCursor = complete ? null :
      Buffer.from(JSON.stringify({ query, scope, index, beforeUid, validity } satisfies FolderCursor)).toString("base64url");
    return { folderCount: paths.length, foldersCompleted: index, complete, searchedWindows, nextCursor, messages };
  };
}

type Cursor = { query: string; validity: string; high: number; after: number };
type SortRequest = PageRequest & { sortBy: SortBy; direction: Direction; query: string; cursor?: Cursor };

function parseCursor(value: unknown, query: string): Cursor | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "string" && value.length <= 512 && /^[A-Za-z0-9_-]+$/.test(value)) {
    try {
      const cursor = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
      if (cursor.query === query && typeof cursor.validity === "string" && /^[1-9]\d{0,9}$/.test(cursor.validity) &&
          Number.isInteger(cursor.high) && cursor.high > 0 && cursor.high <= MAX_UID &&
          Number.isInteger(cursor.after) && cursor.after >= 1 && cursor.after <= cursor.high) return cursor;
    } catch { /* malformed cursor */ }
  }
  throw new MailError("Invalid sort cursor for these filters or sorting options. Restart the sort.");
}

function tooMany(): never {
  throw new MailError("More than 1,000 messages match. Narrow the sort by date, sender or another filter.");
}

async function sortMatches(client: MailClient, mailbox: Mailbox, filter: SearchObject, high: number) {
  if (!mailbox.exists || high < 1) return [];
  const query = { ...filter, uid: "1:" + high };
  // On larger folders ESEARCH can reject broad queries with one count and no list of UIDs.
  const canCount = client.capabilities.has("ESEARCH");
  if (mailbox.exists > SORT_LIMIT && canCount) {
    const result = await client.search(query, { uid: true, returnOptions: ["COUNT"] });
    const count = result && !Array.isArray(result) ? result.count : undefined;
    if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) {
      throw new MailError("Yahoo could not count the matching messages. Retry the sort.");
    }
    if (count > SORT_LIMIT) tooMany();
    if (!count) return [];
  }
  const existsAtStart = mailbox.exists;
  if (existsAtStart > WINDOW * 10 && !canCount) {
    throw new MailError("This folder exceeds the 100,000-message global sort limit for a server without ESEARCH. Use search_mail or sort a smaller folder.");
  }
  // With no ESEARCH, keep each UID response bounded even on a huge mailbox.
  const window = canCount ? existsAtStart : WINDOW;
  const uids: number[] = [];
  for (let first = 1; first <= existsAtStart; first += window) {
    const batch = !canCount && existsAtStart > window
      ? { ...query, seq: first + ":" + Math.min(first + window - 1, existsAtStart) } : query;
    const found = await client.search(batch, { uid: true, strict: true });
    if (!Array.isArray(found)) throw new MailError("Yahoo could not complete the sort search. Retry the sort.");
    if (uids.length + found.length > SORT_LIMIT) tooMany();
    uids.push(...found);
    if (existsAtStart > window && mailbox.exists !== existsAtStart) {
      throw new MailError("The folder changed during the sort search. Retry the sort.");
    }
  }
  return uids;
}

type OrderKey = { uid: number; value: string | number | null };
function orderKey(row: FetchMessageObject, sortBy: SortBy): OrderKey {
  switch (sortBy) {
    case "date": return { uid: row.uid, value: toIso(row.internalDate) };
    case "size": return { uid: row.uid, value: row.size ?? null };
    case "sender": return { uid: row.uid, value: row.envelope?.from?.[0]?.address?.toLowerCase() || null };
    case "subject": return { uid: row.uid, value: row.envelope?.subject?.toLowerCase() || null };
  }
}

function compare(a: OrderKey, b: OrderKey, direction: Direction) {
  if (a.value === b.value) return a.uid - b.uid;
  if (a.value === null) return 1;
  if (b.value === null) return -1;
  const ascending = a.value < b.value ? -1 : 1;
  return direction === "asc" ? ascending : -ascending;
}

async function sortPage(client: MailClient, request: SortRequest) {
  const mailbox = await client.mailboxOpen(request.folder, { readOnly: true });
  const validity = String(mailbox.uidValidity);
  if (request.cursor && request.cursor.validity !== validity) throw new MailboxChangedError("The folder UID validity changed. Restart the sort.");
  const high = request.cursor?.high ?? Math.min(MAX_UID, mailbox.uidNext - 1);
  const matches = await sortMatches(client, mailbox, request.filter, high);
  const keys: OrderKey[] = [];
  const sortField = request.sortBy === "date" ? "internalDate" : request.sortBy === "size" ? "size" : "envelope";
  // Sort the entire matching set before taking a page. Fetch full page headers only for its members.
  for (let start = 0; start < matches.length; start += 100) {
    const rows = await client.fetchAll(matches.slice(start, start + 100), { uid: true, [sortField]: true }, { uid: true });
    keys.push(...rows.map(row => orderKey(row, request.sortBy)));
  }
  keys.sort((a, b) => compare(a, b, request.direction));
  let start = 0;
  if (request.cursor) {
    const anchor = request.cursor.after;
    start = keys.findIndex(key => key.uid === anchor) + 1;
    if (!start) throw new MailError("The previous page's last message was removed or no longer matches. Restart the sort.");
  }
  const page = keys.slice(start, start + request.limit).map(key => key.uid);
  const rows = page.length ? await client.fetchAll(page, headerFields, { uid: true }) : [];
  const byUid = new Map(rows.map(row => [row.uid, header(row)]));
  const messages = page.map(uid => byUid.get(uid)).filter(row => row !== undefined);
  const nextCursor = start + page.length < keys.length
    ? Buffer.from(JSON.stringify({ query: request.query, validity, high, after: page[page.length - 1] })).toString("base64url") : null;
  return {
    folder: request.folder, uidValidity: validity, visibility: "Yahoo IMAP-visible " + request.folder,
    sortBy: request.sortBy, direction: request.direction, totalMatching: keys.length, nextCursor, messages,
  };
}

export function prepareQuery(name: string, args: Record<string, unknown>) {
  if (name === "search_mail_folders") return prepareFolderSearch(args);
  if (name !== "sort_mail" && name !== "search_mail" && name !== "summarize_senders") throw new MailError("Unknown mail tool.");
  checkKeys(args, ["folder", ...filterKeys, ...(name === "sort_mail" ? ["sortBy", "direction", "cursor"] : ["beforeUid", "uidValidity"])]);
  const folder = folderName(args.folder, "INBOX");
  const filter = parseFilters(args);
  const maximum = name === "summarize_senders" ? 200 : 100;
  const limit = args.limit === undefined ? maximum / 2 : integer(args.limit, "limit", maximum);
  if (name !== "sort_mail") {
    const beforeUid = args.beforeUid === undefined ? undefined : integer(args.beforeUid, "beforeUid", MAX_UID);
    const expectedValidity = args.uidValidity === undefined ? undefined : uidValidity(args.uidValidity);
    return (client: MailClient) => readPage(client, { folder, filter, limit, beforeUid, expectedValidity }, name === "summarize_senders");
  }
  const sortBy = args.sortBy === undefined ? "date" : args.sortBy;
  const direction = args.direction === undefined ? "desc" : args.direction;
  if (sortBy !== "date" && sortBy !== "sender" && sortBy !== "subject" && sortBy !== "size") throw new MailError("Invalid sortBy.");
  if (direction !== "asc" && direction !== "desc") throw new MailError("Invalid sort direction.");
  const query = createHash("sha256").update(JSON.stringify({ folder, filter, sortBy, direction })).digest("base64url");
  const cursor = parseCursor(args.cursor, query);
  return (client: MailClient) => sortPage(client, { folder, filter, limit, sortBy, direction, query, cursor });
}
