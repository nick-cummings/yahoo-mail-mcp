import assert from "node:assert/strict";
import test from "node:test";
import { prepareOrganize } from "../src/organize.ts";
import type { MailClient } from "../src/common.ts";
import { organizeTools } from "../../shared/organize-tools.ts";

function folder(path: string, flags: string[] = []) {
  return { path, delimiter: "/", flags: new Set(flags), listed: true, status: { uidValidity: 42n, messages: 2, unseen: 1 } };
}
function fixture(overrides: Record<string, unknown> = {}) {
  const folders = [folder("INBOX"), folder("Receipts"), folder("Paper Bin", ["\\Trash"]), folder("Courrier indésirable", ["\\Junk"])];
  const messages = new Map([[12, new Set(["Custom"])], [13, new Set(["\\Flagged"])], [14, new Set(["\\Deleted"])]]);
  const calls = { moves: [] as [number[], string][], deletes: [] as number[][], creates: [] as string[], foldersDeleted: [] as string[] };
  const options = { uid: true };
  const client = {
    capabilities: new Map([["MOVE", true], ["UIDPLUS", true]]),
    async list() { return folders; },
    async status() { return { uidValidity: 42n, messages: 0 }; },
    async mailboxOpen(path: string, opts: unknown) {
      assert.ok(folders.some(folder => folder.path === path));
      assert.deepEqual(opts, { readOnly: false });
      return { path, uidValidity: 42n };
    },
    async mailboxCreate(path: string) {
      calls.creates.push(path);
      folders.push(folder(path));
      return { path, created: true };
    },
    async mailboxDelete(path: string) {
      calls.foldersDeleted.push(path);
      folders.splice(folders.findIndex(entry => entry.path === path), 1);
      return { path };
    },
    async search(query: { uid: string }, opts: unknown) {
      assert.deepEqual(opts, { ...options, strict: true });
      assert.match(query.uid, /^\d+(,\d+)*$/);
      return query.uid.split(",").map(Number).filter(uid => messages.has(uid));
    },
    async messageMove(uids: number[], target: string, opts: unknown) {
      assert.deepEqual(opts, options);
      calls.moves.push([uids, target]);
      uids.forEach(uid => messages.delete(uid));
      return { uidValidity: 94n, uidMap: new Map(uids.map(uid => [uid, uid + 50])) };
    },
    async messageDelete(uids: number[], opts: unknown) {
      assert.deepEqual(opts, options);
      calls.deletes.push(uids);
      uids.forEach(uid => messages.delete(uid));
      return true;
    },
    async messageFlagsAdd(uids: number[], flags: string[], opts: unknown) {
      assert.deepEqual(opts, options);
      for (const uid of uids) for (const flag of flags) messages.get(uid)?.add(flag);
      return true;
    },
    async messageFlagsRemove(uids: number[], flags: string[], opts: unknown) {
      assert.deepEqual(opts, options);
      for (const uid of uids) for (const flag of flags) messages.get(uid)?.delete(flag);
      return true;
    },
    async fetchAll(uids: number[], fields: unknown, opts: unknown) {
      assert.deepEqual(fields, { uid: true, flags: true });
      assert.deepEqual(opts, options);
      return uids.filter(uid => messages.has(uid)).map(uid => ({ uid, flags: messages.get(uid) }));
    },
    ...overrides,
  } as unknown as MailClient;
  return {
    folders, messages, calls,
    run: async (name: string, args: Record<string, unknown>) => prepareOrganize(name, args)(client),
  };
}
const selection = { uidValidity: "42", uid: 12 };
const deleting = { folder: "Receipts", uidValidity: "42", confirmDelete: true };

test("folder listing exposes exact paths, roles, counts and string validity for subsequent calls", async () => {
  const { run } = fixture();
  const result = await run("list_folders", {});
  assert("folders" in result);
  assert.deepEqual(result.folders[2], {
    path: "Paper Bin", delimiter: "/", selectable: true, specialUse: "\\Trash",
    messages: 2, unread: 1, uidValidity: "42",
  });
});

test("custom folder creation is idempotent and recovers when a concurrent create wins", async () => {
  const { run, calls } = fixture();
  assert.deepEqual(await run("create_folder", { folder: "A/B" }), { folder: "A/B", created: true });
  assert.deepEqual(await run("create_folder", { folder: "A/B" }), { folder: "A/B", created: false });
  assert.deepEqual(calls.creates, ["A/B"]);
  const concurrent = fixture({ mailboxCreate: async () => { concurrent.folders.push(folder("New")); throw new Error("already exists"); } });
  assert.deepEqual(await concurrent.run("create_folder", { folder: "New" }), { folder: "New", created: null });
});

test("delete_folder protects special folders, their descendants, parent folders, and stale identities", async () => {
  const f = fixture();
  f.folders.push(folder("Paper Bin/Child"), folder("Receipts/Sub"), folder("Container", ["\\Noselect"]));
  for (const path of ["inbox", "Paper Bin", "Paper Bin/Child", "Receipts", "Container"]) {
    await assert.rejects(f.run("delete_folder", { ...deleting, folder: path }));
  }
  await assert.rejects(f.run("delete_folder", { ...deleting, folder: "Receipts/Sub", uidValidity: "41" }), /validity changed/);
  assert.deepEqual(f.calls.foldersDeleted, []);
});

test("delete_folder requires an explicit action and separate approval for observed contents", async () => {
  const f = fixture({ status: async () => ({ uidValidity: 42n, messages: 2 }) });
  await assert.rejects(f.run("delete_folder", { ...deleting, confirmDelete: false }), /Confirm/);
  await assert.rejects(f.run("delete_folder", deleting), /deleteContents/);
  assert.deepEqual(f.calls.foldersDeleted, []);
  const args = { ...deleting, deleteContents: true };
  assert.deepEqual(await f.run("delete_folder", args), { folder: "Receipts", status: "deleted" });
  assert.deepEqual(await f.run("delete_folder", args), { folder: "Receipts", status: "alreadyAbsent" });
  assert.deepEqual(f.calls.foldersDeleted, ["Receipts"]);
  const timeout = fixture({ mailboxDelete: async () => { throw new Error("disconnected"); } });
  assert.deepEqual(await timeout.run("delete_folder", deleting), { folder: "Receipts", status: "unconfirmed" });
});

test("targeted moves accept a single UID and bulk selections, including from custom folders", async () => {
  const f = fixture();
  assert.ok("moved" in await f.run("move_mail", { ...selection, destination: "Receipts" }));
  const result = await f.run("move_to_trash", { folder: "Receipts", uidValidity: "42", uids: [12, 13, 400] });
  assert("moved" in result);
  assert.deepEqual(result.moved, [13]);
  assert.deepEqual(result.alreadyAbsent, [12, 400]);
  assert.equal(result.destination, "Paper Bin");
  assert.equal(result.destinationUidValidity, "94");
  assert.deepEqual(result.uidMap, [{ uid: 13, destinationUid: 63 }]);
  assert.deepEqual(f.calls.moves, [[[12], "Receipts"], [[13], "Paper Bin"]]);
  const replay = await f.run("move_to_trash", { ...selection, folder: "Receipts" });
  assert("alreadyAbsent" in replay);
  assert.deepEqual(replay.alreadyAbsent, [12]);
  assert.equal(f.calls.moves.length, 2);
});

test("moves reject unknown, unselectable, ambiguous, same-folder and unconfirmed destinations", async () => {
  const f = fixture();
  f.folders.push(folder("Other trash", ["\\Trash"]), folder("Broken", ["\\Noselect"]));
  for (const destination of ["absent", "Broken", "inbox"]) {
    await assert.rejects(f.run("move_mail", { ...selection, destination }));
  }
  await assert.rejects(f.run("move_to_trash", selection), /unique selectable Trash/);
  assert.deepEqual(f.calls.moves, []);
  const partial = fixture({ messageMove: async () => ({ uidMap: new Map([[13, 100], [44, 101]]) }) });
  const result = await partial.run("move_to_spam", { uidValidity: "42", uids: [12, 13] });
  assert("moved" in result);
  assert.deepEqual(result.moved, [13]);
  assert.deepEqual(result.unconfirmed, [12]);
});

test("delete_mail requires approval, UIDPLUS, matching validity and writable selection", async () => {
  const args = { ...selection, confirmPermanent: true };
  const f = fixture();
  await assert.rejects(f.run("delete_mail", selection), /Confirm/);
  await assert.rejects(f.run("delete_mail", { ...args, uidValidity: "77" }), /validity changed/);
  const unsupported = fixture({ capabilities: new Map() });
  await assert.rejects(unsupported.run("delete_mail", args), /UIDPLUS/);
  const readonly = fixture({ mailboxOpen: async () => ({ uidValidity: 42n, readOnly: true }) });
  await assert.rejects(readonly.run("delete_mail", args), /read-only/);
  for (const box of [f, unsupported, readonly]) assert.deepEqual(box.calls.deletes, []);
});

test("permanent bulk deletion verifies absence and spares unrelated messages flagged Deleted", async () => {
  const f = fixture();
  const args = { uidValidity: "42", uids: [13, 12, 9], confirmPermanent: true };
  const result = await f.run("delete_mail", args);
  assert("removed" in result);
  assert.deepEqual(result.removed, [13, 12]);
  assert.deepEqual(result.alreadyAbsent, [9]);
  assert.deepEqual(result.unconfirmed, []);
  const replay = await f.run("delete_mail", args);
  assert("removed" in replay);
  assert.deepEqual(replay.removed, []);
  assert.deepEqual(replay.alreadyAbsent, [13, 12, 9]);
  assert.deepEqual(f.calls.deletes, [[13, 12]]);
  assert.deepEqual([...f.messages], [[14, new Set(["\\Deleted"])]]);
});

test("delete reports remaining UIDs, lost acknowledgements and failed verifications as unconfirmed", async () => {
  for (const reply of [async () => true, async () => false, async () => { throw new Error("timeout"); }]) {
    const f = fixture({ messageDelete: reply });
    const result = await f.run("delete_mail", { ...selection, confirmPermanent: true });
    assert("removed" in result);
    assert.deepEqual(result.removed, []);
    assert.deepEqual(result.unconfirmed, [12]);
  }
  let searches = 0;
  const f = fixture({ search: async () => ++searches === 1 ? [12] : false });
  const result = await f.run("delete_mail", { ...selection, confirmPermanent: true });
  assert("removed" in result);
  assert.deepEqual(result.unconfirmed, [12]);
});

test("mail flags handle mixed single and bulk changes, preserving other flags", async () => {
  const f = fixture();
  const result = await f.run("set_mail_flags", { uidValidity: "42", uids: [12, 13, 9], read: true, flagged: false });
  assert("confirmed" in result);
  assert.deepEqual(result.confirmed, [12, 13]);
  assert.deepEqual(result.alreadyAbsent, [9]);
  assert.deepEqual(f.messages.get(12), new Set(["Custom", "\\Seen"]));
  assert.deepEqual(f.messages.get(13), new Set(["\\Seen"]));
  await f.run("set_mail_flags", { ...selection, read: false, flagged: true });
  assert.deepEqual(f.messages.get(12), new Set(["Custom", "\\Flagged"]));
  const partial = fixture({ messageFlagsAdd: async () => false });
  const uncertain = await partial.run("set_mail_flags", { ...selection, read: true });
  assert("confirmed" in uncertain);
  assert.deepEqual(uncertain.confirmed, []);
  assert.deepEqual(uncertain.unconfirmed, [12]);
});

test("selection and folder inputs validate before IMAP, including whole-batch limits", () => {
  const invalid = [
    ["set_mail_flags", selection], ["set_mail_flags", { ...selection, flagged: 1 }],
    ["move_to_review", { ...selection, uids: [13] }], ["move_to_spam", { uidValidity: "42", uids: [12, 12] }],
    ["move_to_trash", { uidValidity: "42", uids: Array.from({ length: 101 }, (_, index) => index + 1) }],
    ["delete_mail", { ...selection, uid: "1:*", confirmPermanent: true }], ["move_mail", selection],
    ["move_mail", { ...selection, destination: "x\r\n" }], ["delete_folder", { ...deleting, deleteContents: "true" }],
    ["create_folder", {}], ["list_folders", { unexpected: false }],
  ] as const;
  for (const [name, args] of invalid) assert.throws(() => prepareOrganize(name, args));
});

test("permanent deletion descriptors expose confirmations, destructive annotations, and exact folder selection", () => {
  for (const [name, key] of [["delete_mail", "confirmPermanent"], ["delete_folder", "confirmDelete"]]) {
    const tool = organizeTools.find(tool => tool.name === name)!;
    assert.equal(tool.annotations.destructiveHint, true);
    assert.ok(tool.inputSchema.required.includes(key));
    assert.ok(tool.inputSchema.required.includes("uidValidity"));
  }
});
