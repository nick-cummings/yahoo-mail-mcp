import type { ImapFlow, SearchObject } from "imapflow";

const MAX_UID = 4_294_967_295;
const UID_WINDOW = 10_000;
const REVIEW_FOLDER = "Cleanup Review";

interface MailEnvironment {
  YAHOO_EMAIL: string;
  YAHOO_APP_PASSWORD: string;
}

type MailClient = Pick<ImapFlow,
  "capabilities" | "mailboxOpen" | "list" | "mailboxCreate" | "search" | "fetchAll" | "fetchOne" | "messageMove"
>;

type SearchRequest = {
  name: "search_mail" | "summarize_senders";
  filter: SearchObject;
  beforeUid?: number;
  limit: number;
};

type MoveRequest = {
  name: "move_to_review" | "move_to_spam";
  uidValidity: string;
  uids: number[];
};

export class MailError extends Error {}

function integer(value: unknown, name: string, maximum: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > maximum) {
    throw new MailError(`${name} must be an integer from 1 to ${maximum}.`);
  }
  return value;
}

function dateFilter(value: unknown, name: string): Date {
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const date = new Date(value + "T00:00:00.000Z");
    if (Number.isFinite(date.valueOf()) && date.toISOString().slice(0, 10) === value) return date;
  }
  throw new MailError(`${name} must be a valid YYYY-MM-DD date.`);
}

function checkKeys(args: Record<string, unknown>, keys: string[]) {
  if (!args || typeof args !== "object" || Array.isArray(args) ||
      Object.keys(args).some(key => !keys.includes(key))) {
    throw new MailError("Invalid tool arguments.");
  }
}

function parseRequest(name: string, args: Record<string, unknown>): SearchRequest | MoveRequest {
  if (name === "move_to_review" || name === "move_to_spam") {
    checkKeys(args, ["uidValidity", "uids"]);
    if (typeof args.uidValidity !== "string" || !/^[1-9]\d{0,9}$/.test(args.uidValidity) ||
        Number(args.uidValidity) > MAX_UID) throw new MailError("Invalid uidValidity.");
    if (!Array.isArray(args.uids) || !args.uids.length || args.uids.length > 100) {
      throw new MailError("Provide 1 to 100 message UIDs.");
    }
    const uids = args.uids.map(uid => integer(uid, "UID", MAX_UID));
    if (new Set(uids).size !== uids.length) throw new MailError("Message UIDs must be unique.");
    return { name, uidValidity: args.uidValidity, uids };
  }
  if (name !== "search_mail" && name !== "summarize_senders") throw new MailError("Unknown mail tool.");
  const keys = ["since", "before", "beforeUid", "limit"];
  if (name === "search_mail") keys.push("from", "subject");
  checkKeys(args, keys);

  const filter: SearchObject = {};
  for (const key of ["from", "subject"] as const) {
    const value = args[key];
    if (value === undefined) continue;
    if (typeof value !== "string" || !value.trim() || value.length > 200 || /[\x00-\x1f\x7f]/.test(value)) {
      throw new MailError(`${key} must contain 1 to 200 characters of text.`);
    }
    filter[key] = value.trim();
  }
  if (args.since !== undefined) filter.since = dateFilter(args.since, "since");
  if (args.before !== undefined) filter.before = dateFilter(args.before, "before");
  if (filter.since && filter.before && filter.since >= filter.before) {
    throw new MailError("before must be later than since.");
  }
  const beforeUid = args.beforeUid === undefined ? undefined : integer(args.beforeUid, "beforeUid", MAX_UID);
  const maximum = name === "search_mail" ? 100 : 200;
  const limit = args.limit === undefined ? maximum / 2 : integer(args.limit, "limit", maximum);
  return { name, filter, beforeUid, limit };
}

function safeText(value: string | undefined, maxLength: number) {
  return (value ?? "").replace(/[\x00-\x1f\x7f]/g, " ").slice(0, maxLength);
}

async function searchUids(client: MailClient, query: SearchObject): Promise<number[]> {
  const uids = await client.search(query, { uid: true });
  if (!Array.isArray(uids)) throw new MailError("Yahoo could not complete the search. Try again.");
  return uids;
}

function toIso(value: string | Date | undefined) {
  if (!value) return null;
  const date = new Date(value);
  return Number.isFinite(date.valueOf()) ? date.toISOString() : null;
}

async function readPage(client: MailClient, request: SearchRequest, mailbox: Awaited<ReturnType<ImapFlow["mailboxOpen"]>>) {
  // UID ranges bound both the server's SEARCH response and the largest possible list held in memory.
  // A sparse or selective search can return an empty page with a cursor leading to older UIDs.
  const high = Math.min(MAX_UID, mailbox.uidNext - 1, (request.beforeUid ?? MAX_UID + 1) - 1);
  // Yahoo may expose only the newest part of a large mailbox via standard IMAP.
  // Sequence number 1 finds the oldest *visible* UID and avoids traversing invisible history.
  const oldest = mailbox.exists ? await client.fetchOne(1, { uid: true }) : false;
  if (mailbox.exists && !oldest) throw new MailError("Yahoo could not establish the start of the visible INBOX. Retry the search.");
  const oldestVisibleUid = oldest ? oldest.uid : null;
  const low = Math.max(oldestVisibleUid ?? 1, high - UID_WINDOW + 1);
  const canScan = oldestVisibleUid !== null && high >= low;
  const matching = canScan
    ? (await searchUids(client, { ...request.filter, uid: `${low}:${high}` })).sort((a, b) => b - a)
    : [];
  const page = matching.slice(0, request.limit);
  let nextBeforeUid: number | null = null;
  if (matching.length > request.limit) nextBeforeUid = page[page.length - 1];
  else if (canScan && oldestVisibleUid !== null && low > oldestVisibleUid) nextBeforeUid = low;
  const rows = page.length
    ? await client.fetchAll(page, { uid: true, envelope: true, internalDate: true }, { uid: true })
    : [];
  const messages = rows.map(row => ({
    uid: row.uid,
    from: safeText(row.envelope?.from?.[0]?.address, 320),
    senderName: safeText(row.envelope?.from?.[0]?.name, 100),
    subject: safeText(row.envelope?.subject, 200),
    date: toIso(row.internalDate),
  })).sort((a, b) => b.uid - a.uid);
  const details = {
    folder: "INBOX",
    uidValidity: String(mailbox.uidValidity),
    scannedUidRange: canScan ? { low, high } : null,
    nextBeforeUid,
    messagesOnPage: messages.length,
    visibility: "Yahoo IMAP-visible INBOX",
    visibleInboxSize: mailbox.exists,
    oldestVisibleUid,
  };
  if (request.name === "search_mail") return { ...details, messages };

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
  return {
    ...details, countScope: "this page",
    senders: [...senders.values()].sort((a, b) => b.count - a.count || a.from.localeCompare(b.from)),
  };
}

async function destination(client: MailClient, name: MoveRequest["name"]) {
  const folders = await client.list();
  if (name === "move_to_spam") {
    // Only a Junk designation supplied by the server qualifies. Folder names are localized.
    const junk = folders.filter(folder => folder.flags.has("\\Junk") && !folder.flags.has("\\Noselect") &&
      folder.path.toUpperCase() !== "INBOX");
    if (junk.length !== 1) throw new MailError("Yahoo did not identify a unique selectable Spam folder.");
    return junk[0].path;
  }
  const ensureSelectable = (folder: (typeof folders)[number]) => {
    if (folder.flags.has("\\Noselect") || folder.specialUse) {
      throw new MailError("Cleanup Review exists as a reserved or non-selectable folder.");
    }
    return folder.path;
  };
  const existing = folders.find(folder => folder.path === REVIEW_FOLDER);
  if (existing) return ensureSelectable(existing);
  try {
    await client.mailboxCreate(REVIEW_FOLDER);
  } catch {
    // A concurrent request may have created the folder after the first LIST.
    const created = (await client.list()).find(folder => folder.path === REVIEW_FOLDER);
    if (created) return ensureSelectable(created);
    throw new MailError("Yahoo could not create Cleanup Review.");
  }
  return REVIEW_FOLDER;
}

async function moveMessages(client: MailClient, request: MoveRequest, actualValidity: string) {
  if (request.uidValidity !== actualValidity) {
    throw new MailError("The INBOX UID validity changed. Search again before moving these messages.");
  }
  if (!client.capabilities.has("MOVE")) {
    throw new MailError("This mailbox does not advertise native IMAP MOVE.");
  }
  const present = new Set(await searchUids(client, { uid: request.uids.join(",") }));
  const found = request.uids.filter(uid => present.has(uid));
  const alreadyAbsent = request.uids.filter(uid => !present.has(uid));
  const base = { folder: "INBOX", visibility: "Yahoo IMAP-visible INBOX", uidValidity: actualValidity, alreadyAbsent };
  if (!found.length) {
    return { ...base, destination: null, moved: [], unconfirmed: [] };
  }
  const target = await destination(client, request.name);
  // A successful MOVE without COPYUID has no per-message evidence. Do not claim an exact
  // count even on success, since another client could have moved a listed UID concurrently.
  let moved: number[] = [];
  try {
    const result = await client.messageMove(found, target, { uid: true });
    if (result && result.uidMap) {
      const uidMap = result.uidMap;
      moved = found.filter(uid => uidMap.has(uid));
    }
  } catch {
    // The remote server may have committed the MOVE before a timeout or disconnect.
    return { ...base, destination: target, moved: [], unconfirmed: found };
  }
  return { ...base, destination: target, moved, unconfirmed: found.filter(uid => !moved.includes(uid)) };
}

async function runParsed(client: MailClient, request: SearchRequest | MoveRequest) {
  const mailbox = await client.mailboxOpen("INBOX", { readOnly: !("uids" in request) });
  if ("uids" in request) return moveMessages(client, request, String(mailbox.uidValidity));
  return readPage(client, request, mailbox);
}

// Exercise the same selection, pagination and move path with a deterministic mailbox in tests.
export async function runWithMailClient(client: MailClient, name: string, args: Record<string, unknown>) {
  return runParsed(client, parseRequest(name, args));
}

async function withConnection<T>(env: MailEnvironment, operation: (client: ImapFlow) => Promise<T>): Promise<T> {
  if (!env.YAHOO_EMAIL || !env.YAHOO_APP_PASSWORD) throw new MailError("Yahoo credentials have not been configured.");
  const { ImapFlow } = await import("imapflow");
  const client = new ImapFlow({
    host: "imap.mail.yahoo.com", port: 993, secure: true,
    auth: { user: env.YAHOO_EMAIL, pass: env.YAHOO_APP_PASSWORD },
    tls: { minVersion: "TLSv1.2", rejectUnauthorized: true },
    logger: false, disableAutoIdle: true, connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 20_000,
  });
  // ImapFlow also emits socket failures outside a pending command. Never log raw protocol data.
  client.on("error", () => {});
  try {
    await client.connect();
    return await operation(client);
  } catch (error) {
    if (error instanceof MailError) throw error;
    throw new MailError("Yahoo could not complete this mailbox request. Check the connection and credentials.");
  } finally {
    client.close();
  }
}

export async function runMail(name: string, args: Record<string, unknown>, env: MailEnvironment) {
  const request = parseRequest(name, args);
  return withConnection(env, client => runParsed(client, request));
}

export async function checkConnection(env: MailEnvironment) {
  return withConnection(env, async client => {
    await client.mailboxOpen("INBOX", { readOnly: true });
    return { connected: true };
  });
}
