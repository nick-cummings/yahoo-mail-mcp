import assert from "node:assert/strict";
import test from "node:test";
import { prepareQuery } from "../src/query.ts";
import type { MailClient } from "../src/common.ts";
import type { SearchObject } from "imapflow";

type Box = { path: string; validity: number; uids: number[]; flags: string[]; listed: boolean };
const box = (path: string, validity: number, uids: number[], flags: string[] = [], listed = true): Box =>
  ({ path, validity, uids, flags, listed });

function fixture(boxes: Box[]) {
  const opened: string[] = [];
  const queries: {path: string; criteria: SearchObject}[] = [];
  let selected: Box;
  const client = {
    async list() {
      return boxes.map(({path, flags, listed}) => ({path, flags: new Set(flags), listed}));
    },
    async mailboxOpen(path: string, options: object) {
      assert.deepEqual(options, {readOnly: true});
      opened.push(path);
      const match = boxes.find(folder => folder.path === path);
      assert.ok(match);
      selected = match;
      return {uidValidity: BigInt(selected.validity), uidNext: Math.max(0, ...selected.uids) + 1, exists: selected.uids.length};
    },
    async fetchOne(seq: number, fields: object) {
      assert.equal(seq, 1);
      assert.deepEqual(fields, {uid: true});
      return {uid: Math.min(...selected.uids)};
    },
    async search(criteria: SearchObject, options: object) {
      queries.push({path: selected.path, criteria});
      assert.deepEqual(options, {uid: true, strict: true});
      const [low, high] = String(criteria.uid).split(":").map(Number);
      return selected.uids.filter(uid => uid >= low && uid <= high);
    },
    async fetchAll(uids: number[], fields: Record<string, unknown>, options: object) {
      assert.deepEqual(options, {uid: true});
      assert.equal(fields.envelope, true);
      return uids.map(uid => ({uid, envelope: {subject: "Statement " + uid}}));
    },
  } as unknown as MailClient;
  const run = async (args: Record<string, unknown> = {}) => {
    const result = await prepareQuery("search_mail_folders", args)(client);
    assert("searchedWindows" in result);
    return result;
  };
  return { opened, queries, run };
}

test("explicit cross-folder search preserves folder identity for equal UIDs and forwards identical filters", async () => {
  const { opened, queries, run } = fixture([box("INBOX", 2, [11, 13]), box("Receipts", 7, [13]), box("Trash", 6, [13])]);
  const result = await run({folders: ["Receipts", "inbox"], keyword: "bill", recipient: "person@example.test", unread: true});
  assert.deepEqual(opened, ["Receipts", "INBOX"]);
  assert.deepEqual(result.messages.map(({folder, uidValidity, uid}) => [folder, uidValidity, uid]), [
    ["Receipts", "7", 13], ["INBOX", "2", 13], ["INBOX", "2", 11],
  ]);
  assert.deepEqual(queries.map(({criteria: {uid, ...filters}}) => filters), Array(2).fill({
    text: "bill", or: [{to: "person@example.test"}, {cc: "person@example.test"}, {bcc: "person@example.test"}], seen: false,
  }));
  assert.equal(result.folderCount, 2);
  assert.equal(result.foldersCompleted, 2);
  assert.equal(result.complete, true);
  assert.equal(result.nextCursor, null);
});

test("all-folder search traverses selectable paths deterministically and resumes after four empty folders", async () => {
  const boxes = [
    box("F", 8, [3]), box("INBOX", 2, []), box("A", 3, []), box("B", 4, []), box("C", 5, []),
    box("Not listed", 6, [9], [], false), box("Container", 6, [9], ["\\Noselect"]), box("Gone", 1, [8], ["\\NonExistent"]),
  ];
  const {opened, run} = fixture(boxes);
  const first = await run();
  assert.deepEqual(opened, ["INBOX", "A", "B", "C"]);
  assert.equal(first.folderCount, 5);
  assert.equal(first.foldersCompleted, 4);
  assert.equal(first.complete, false);
  assert.deepEqual(first.messages, []);
  assert.ok(first.nextCursor);
  boxes.reverse();
  const second = await run({cursor: first.nextCursor});
  assert.deepEqual(second.messages.map(row => row.folder), ["F"]);
  assert.equal(second.complete, true);
  assert.equal(second.nextCursor, null);
});

test("a cursor inside a folder skips newer arrivals, crosses folders without dropping matches, and checks UID validity", async () => {
  const inbox = box("INBOX", 22, [3, 6, 8]);
  const {run} = fixture([inbox, box("Archive", 31, [4])]);
  const first = await run({limit: 2});
  assert.deepEqual(first.messages.map(row => row.uid), [8, 6]);
  assert.equal(first.foldersCompleted, 0);
  assert.ok(first.nextCursor);
  inbox.uids.push(13);
  const second = await run({limit: 5, cursor: first.nextCursor});
  assert.deepEqual(second.messages.map(row => [row.folder, row.uid]), [["INBOX", 3], ["Archive", 4]]);
  assert.equal(second.complete, true);
  inbox.validity++;
  await assert.rejects(run({cursor: first.nextCursor}), /validity changed/);
});

test("sparse UID windows advance even when a page contains no results", async () => {
  const {run} = fixture([box("INBOX", 1, [3, 120_001])]);
  const first = await run({limit: 5});
  assert.deepEqual(first.messages.map(row => row.uid), [120_001]);
  assert.equal(first.searchedWindows.length, 4);
  assert.ok(first.nextCursor);
  const middle = await run({cursor:first.nextCursor});
  assert.deepEqual(middle.messages, []);
  assert.equal(middle.complete, false);
  assert.ok(middle.nextCursor);
  assert.notEqual(middle.nextCursor, first.nextCursor);
  const last = await run({cursor:middle.nextCursor});
  assert.deepEqual(last.messages.map(row => row.uid), [3]);
  assert.equal(last.complete, true);
});

test("cursors reject a changed folder list, reordered targets, changed filters and malformed input", async () => {
  const boxes = [box("INBOX", 2, [9, 11]), box("Receipts", 7, [13])];
  const {run} = fixture(boxes);
  const {nextCursor} = await run({limit:1});
  assert.ok(nextCursor);
  boxes.push(box("Saved", 8, [2]));
  await assert.rejects(run({cursor:nextCursor}), /folder list changed/);
  const selected = await run({folders:["Receipts","INBOX"], limit:1, from:"bank"});
  assert.ok(selected.nextCursor);
  for (const args of [
    {folders:["Receipts","INBOX"], from:"other"}, {folders:["INBOX","Receipts"], from:"bank"}, {from:"bank"},
  ]) {
    await assert.rejects(run({...args, cursor:selected.nextCursor}), /Invalid cross-folder cursor/);
  }
  for (const cursor of [false, "", "//==", Buffer.from("null").toString("base64url"), "x".repeat(513)]) {
    assert.throws(() => prepareQuery("search_mail_folders", {cursor}), /Invalid cross-folder cursor/);
  }
});

test("invalid folder requests fail before searching and an account without selectable folders completes", async () => {
  for (const args of [{folders:[]}, {folders:["INBOX","inbox"]}, {folders:"all"}, {folders:["\n"]},
    {folders:Array(51).fill("folder")}, {folder:"INBOX"}, {limit:101}, {limit:0}, {beforeUid:2}]) {
    assert.throws(() => prepareQuery("search_mail_folders", args));
  }
  const {run, opened} = fixture([box("Gone", 4, [], ["\\nOsElEcT"])]);
  for (const folder of ["Gone","No such folder"]) await assert.rejects(run({folders:[folder]}), /missing or cannot be selected/);
  const result = await run();
  assert.deepEqual(opened, []);
  assert.deepEqual(result.messages, []);
  assert.equal(result.folderCount, 0);
  assert.equal(result.complete, true);
  assert.equal(result.nextCursor, null);
});
