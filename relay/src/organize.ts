import {
  checkKeys, folderName, MailError, MailboxChangedError, searchUids, selectedUids, uidValidity, type MailClient,
} from "./common.ts";

import { unconfirmedWriteDiagnostic, writeReceipt } from "./diagnose.ts";

const REVIEW_FOLDER = "Cleanup Review";
const specialFlags = new Set(["\\all", "\\allmail", "\\archive", "\\drafts", "\\flagged", "\\important", "\\inbox", "\\junk", "\\sent", "\\spam", "\\starred", "\\trash"]);
type Folder = Awaited<ReturnType<MailClient["list"]>>[number];

function hasFlag(flags: Set<string>, expected: string) {
  return [...flags].some(flag => flag.toLowerCase() === expected.toLowerCase());
}

function sameFolder(a: string, b: string) {
  return a === b || (a.toUpperCase() === "INBOX" && b.toUpperCase() === "INBOX");
}

function reserved(folder: Folder) {
  return folder.path.toUpperCase() === "INBOX" || Boolean(folder.specialUse) ||
    [...folder.flags].some(flag => specialFlags.has(flag.toLowerCase()));
}

export function selectable(folder: Folder) {
  return folder.listed !== false && !hasFlag(folder.flags, "\\Noselect") && !hasFlag(folder.flags, "\\NonExistent");
}

function childOf(path: string, parent: Folder) {
  return Boolean(parent.delimiter && path.startsWith(parent.path + parent.delimiter));
}

async function listFolders(client: MailClient) {
  const folders = await client.list({ statusQuery: { messages: true, unseen: true, uidValidity: true } });
  return { folders: folders.map(folder => ({
    path: folder.path, delimiter: folder.delimiter, selectable: selectable(folder),
    specialUse: folder.specialUse ?? [...folder.flags].find(flag => specialFlags.has(flag.toLowerCase())) ?? null,
    messages: folder.status?.messages ?? null, unread: folder.status?.unseen ?? null,
    uidValidity: folder.status?.uidValidity?.toString() ?? null,
  })) };
}

function customSelectable(folder: Folder) {
  if (!selectable(folder) || reserved(folder)) throw new MailError("The named folder is reserved or non-selectable.");
  return folder.path;
}

async function ensureFolder(client: MailClient, path: string, folders: Folder[]) {
  const existing = folders.find(folder => sameFolder(folder.path, path));
  if (existing) return { folder: customSelectable(existing), created: false };
  let cause: unknown;
  try {
    const result = await client.mailboxCreate(path);
    if (result?.created) return { folder: result.path, created: true };
  } catch (error) {
    cause = error;
    // A simultaneous CREATE or lost acknowledgement may still leave a usable folder.
  }
  const after = (await client.list()).find(folder => sameFolder(folder.path, path));
  if (after) return { folder: customSelectable(after), created: null };
  throw new MailError("Yahoo could not confirm the requested folder exists.", unconfirmedWriteDiagnostic(cause));
}

async function deleteFolder(client: MailClient, path: string, validity: string, deleteContents: boolean) {
  const folders = await client.list();
  const target = folders.find(folder => sameFolder(folder.path, path));
  if (!target) return { folder: path, status: "alreadyAbsent" };
  customSelectable(target);
  if (folders.some(folder => reserved(folder) && childOf(path, folder))) {
    throw new MailError("Folders inside a reserved folder cannot be deleted.");
  }
  if (hasFlag(target.flags, "\\HasChildren") || folders.some(folder => childOf(folder.path, target))) {
    throw new MailError("Only a folder without subfolders can be deleted.");
  }
  const status = await client.status(target.path, { uidValidity: true, messages: true });
  if (!status || status.uidValidity?.toString() !== validity) {
    throw new MailboxChangedError("Folder UID validity changed. List folders again before deleting.");
  }
  if (!deleteContents && status.messages !== 0) {
    throw new MailError("The folder is nonempty or its size is unknown. Deleting its contents requires deleteContents: true.");
  }
  // IMAP DELETE is path-based, with no atomic UIDVALIDITY or emptiness precondition.
  // Caller explicitly approves deletion of the leaf and all contents at execution time.
  try {
    const result = await client.mailboxDelete(target.path);
    return { folder: target.path, status: result?.path === target.path ? "deleted" : "unconfirmed" };
  } catch (error) {
    return writeReceipt({ folder: target.path, status: "unconfirmed" }, error);
  }
}

async function moveTarget(client: MailClient, name: string, destination?: string) {
  const folders = await client.list();
  if (name === "move_to_review") return (await ensureFolder(client, REVIEW_FOLDER, folders)).folder;
  if (destination !== undefined) {
    const target = folders.find(folder => sameFolder(folder.path, destination) && selectable(folder));
    if (!target) throw new MailError("The destination must be an existing selectable folder. Use list_folders.");
    return target.path;
  }
  const spam = name === "move_to_spam";
  const role = spam ? "\\Junk" : "\\Trash";
  const matches = folders.filter(folder => selectable(folder) &&
    (hasFlag(folder.flags, role) || (folder.specialUseSource === "extension" && folder.specialUse === role)) &&
    folder.path.toUpperCase() !== "INBOX");
  if (matches.length !== 1) throw new MailError(`Yahoo did not identify a unique selectable ${spam ? "Spam" : "Trash"} folder.`);
  return matches[0].path;
}

interface Selection {
  folder: string;
  uidValidity: string;
  uids: number[];
}

async function locate(client: MailClient, selection: Selection, capability?: string) {
  const mailbox = await client.mailboxOpen(selection.folder, { readOnly: false });
  if (selection.uidValidity !== String(mailbox.uidValidity)) {
    throw new MailboxChangedError("Folder UID validity changed. Search again before updating these messages.");
  }
  if (mailbox.readOnly) throw new MailError("Yahoo opened the source folder read-only.");
  if (capability && !client.capabilities.has(capability)) {
    const needed = capability === "MOVE" ? "native IMAP MOVE" : "UIDPLUS for targeted permanent deletion";
    throw new MailError(`This mailbox does not advertise ${needed}.`);
  }
  const present = new Set(await searchUids(client, { uid: selection.uids.join(",") }));
  return {
    found: selection.uids.filter(uid => present.has(uid)),
    summary: {
      folder: selection.folder, visibility: "Yahoo IMAP-visible " + selection.folder,
      uidValidity: selection.uidValidity, alreadyAbsent: selection.uids.filter(uid => !present.has(uid)),
    },
  };
}

async function moveMail(client: MailClient, name: string, selection: Selection, destination?: string) {
  const { found, summary } = await locate(client, selection, "MOVE");
  if (!found.length) return { ...summary, destination: null, destinationUidValidity: null, uidMap: [], moved: [], unconfirmed: [] };
  const target = await moveTarget(client, name, destination);
  if (sameFolder(target, selection.folder)) throw new MailError("Source and destination must be different folders.");
  let destinationUidValidity: string | null = null;
  let cause: unknown;
  const uidMap: { uid: number; destinationUid: number }[] = [];
  try {
    const receipt = await client.messageMove(found, target, { uid: true });
    if (receipt && receipt.uidMap) {
      destinationUidValidity = receipt.uidValidity?.toString() ?? null;
      for (const uid of found) {
        const destinationUid = receipt.uidMap.get(uid);
        if (destinationUid !== undefined) uidMap.push({ uid, destinationUid });
      }
    }
  } catch (error) {
    cause = error;
    // An interrupted MOVE can commit without its UID mapping reaching the client.
  }
  const moved = uidMap.map(entry => entry.uid);
  return writeReceipt({ ...summary, destination: target, destinationUidValidity, uidMap, moved, unconfirmed: found.filter(uid => !moved.includes(uid)) }, cause);
}

async function deleteMail(client: MailClient, selection: Selection) {
  const { found, summary } = await locate(client, selection, "UIDPLUS");
  let cause: unknown;
  let removed: number[] = [];
  if (found.length) {
    try {
      // With UIDPLUS, ImapFlow issues UID STORE followed by UID EXPUNGE for this UID set.
      if (await client.messageDelete(found, { uid: true })) {
        const remaining = new Set(await searchUids(client, { uid: found.join(",") }));
        removed = found.filter(uid => !remaining.has(uid));
      }
    } catch (error) {
      cause = error;
      // A timeout between STORE and UID EXPUNGE may leave selected messages flagged Deleted.
    }
  }
  return writeReceipt({ ...summary, removed, unconfirmed: found.filter(uid => !removed.includes(uid)) }, cause);
}

async function setFlags(client: MailClient, selection: Selection, requested: Map<string, boolean>) {
  const { found, summary } = await locate(client, selection);
  let cause: unknown;
  let confirmed: number[] = [];
  if (found.length) {
    try {
      const add = [...requested].filter(([, enabled]) => enabled).map(([flag]) => flag);
      const remove = [...requested].filter(([, enabled]) => !enabled).map(([flag]) => flag);
      if (add.length) await client.messageFlagsAdd(found, add, { uid: true });
      if (remove.length) await client.messageFlagsRemove(found, remove, { uid: true });
      const messages = await client.fetchAll(found, { uid: true, flags: true }, { uid: true });
      const verified = new Set(messages.filter(row =>
        row.flags && [...requested].every(([flag, enabled]) => hasFlag(row.flags!, flag) === enabled),
      ).map(row => row.uid));
      confirmed = found.filter(uid => verified.has(uid));
    } catch (error) {
      cause = error;
      // A command may have applied to some UIDs. Only report a verified final state.
    }
  }
  return writeReceipt({ ...summary, confirmed, unconfirmed: found.filter(uid => !confirmed.includes(uid)) }, cause);
}

export function prepareOrganize(name: string, args: Record<string, unknown>) {
  if (name === "list_folders") {
    checkKeys(args, []);
    return listFolders;
  }
  if (name === "create_folder" || name === "delete_folder") {
    const creating = name === "create_folder";
    checkKeys(args, creating ? ["folder"] : ["folder", "uidValidity", "confirmDelete", "deleteContents"]);
    if (args.folder === undefined) throw new MailError("A folder path is required.");
    const path = folderName(args.folder);
    if (creating) return async (client: MailClient) => ensureFolder(client, path, await client.list());
    if (args.confirmDelete !== true) throw new MailError("Confirm permanent deletion of the folder and all of its contents.");
    const validity = uidValidity(args.uidValidity);
    if (args.deleteContents !== undefined && typeof args.deleteContents !== "boolean") throw new MailError("deleteContents must be a boolean.");
    const deleteContents = args.deleteContents === true;
    return (client: MailClient) => deleteFolder(client, path, validity, deleteContents);
  }
  const keys = ["folder", "uid", "uids", "uidValidity"];
  if (name === "move_mail") keys.push("destination");
  else if (name === "delete_mail") keys.push("confirmPermanent");
  else if (name === "set_mail_flags") keys.push("read", "flagged");
  else if (!["move_to_spam", "move_to_trash", "move_to_review"].includes(name)) throw new MailError("Unknown mail tool.");
  checkKeys(args, keys);
  const selection = { folder: folderName(args.folder, "INBOX"), uidValidity: uidValidity(args.uidValidity), uids: selectedUids(args) };
  if (name === "delete_mail") {
    if (args.confirmPermanent !== true) throw new MailError("Confirm permanent deletion of the selected messages.");
    return (client: MailClient) => deleteMail(client, selection);
  }
  if (name === "set_mail_flags") {
    const requested = new Map<string, boolean>();
    for (const [key, flag] of [["read", "\\Seen"], ["flagged", "\\Flagged"]]) {
      if (args[key] === undefined) continue;
      const value = args[key];
      if (typeof value !== "boolean") throw new MailError(`${key} must be a boolean.`);
      requested.set(flag, value);
    }
    if (!requested.size) throw new MailError("Supply read or flagged.");
    return (client: MailClient) => setFlags(client, selection, requested);
  }
  let destination: string | undefined;
  if (name === "move_mail") {
    if (args.destination === undefined) throw new MailError("A destination folder is required.");
    destination = folderName(args.destination);
  }
  return (client: MailClient) => moveMail(client, name, selection, destination);
}
