import assert from "node:assert/strict";
import test from "node:test";
import type { FetchMessageObject, SearchObject } from "imapflow";
import type { MailClient } from "../src/common.ts";
import { prepareQuery } from "../src/query.ts";
import { queryTools } from "../../shared/query-tools.ts";

function message(uid: number, subject: string, from: string, day: number, size: number): FetchMessageObject {
  return {
    seq: uid, uid, size, internalDate: new Date(Date.UTC(2026, 0, day)),
    flags: new Set(["\\Seen", "\\Flagged"]),
    envelope: {
      subject, from: [{ address: from, name: "Sender " + uid }],
      to: [{ address: "nick@example.com" }], cc: [{ address: "team@example.com" }],
    },
  };
}
const examples = [
  message(3, "firsT", "z@example.com", 3, 15),
  message(5, "LAST", "a@example.com", 1, 30),
  message(8, "First", "b@example.com", 2, 25),
];

function fixture(rows = [...examples], overrides: Record<string, unknown> = {}) {
  const queries: SearchObject[] = [];
  const opened: string[] = [];
  const fetches: number[][] = [];
  const state = { uidValidity: 9n, uidNext: 10, exists: rows.length };
  const client = {
    capabilities: new Map(),
    async mailboxOpen(folder: string, options: unknown) {
      assert.deepEqual(options, { readOnly: true });
      opened.push(folder);
      return state;
    },
    async fetchOne(seq: number, fields: unknown) {
      assert.equal(seq, 1);
      assert.deepEqual(fields, { uid: true });
      return rows[0] ?? false;
    },
    async search(query: SearchObject, options: { uid: boolean }) {
      assert.equal(options.uid, true);
      queries.push(query);
      const [low, high] = String(query.uid).split(":").map(Number);
      return rows.filter(row => row.uid >= low && row.uid <= high).map(row => row.uid);
    },
    async fetchAll(uids: number[], _fields: unknown, options: unknown) {
      assert.deepEqual(options, { uid: true });
      fetches.push(uids);
      return rows.filter(row => uids.includes(row.uid));
    },
    ...overrides,
  } as unknown as MailClient;
  const invoke = (name: string, args: Record<string, unknown>) => prepareQuery(name, args)(client);
  const sort = async (args: Record<string, unknown>) => {
    const result = await invoke("sort_mail", args);
    assert("sortBy" in result);
    return result;
  };
  return { rows, state, queries, opened, fetches, invoke, sort };
}

test("all query tools are discoverable with search filters and read-only annotations", () => {
  assert.deepEqual(queryTools.map(tool => tool.name), ["search_mail", "summarize_senders", "sort_mail", "search_mail_folders"]);
  for (const tool of queryTools) {
    assert.equal(tool.annotations.readOnlyHint, true);
    for (const key of [tool.name === "search_mail_folders" ? "folders" : "folder", "recipient", "body", "keyword", "bcc", "seen", "unread", "flagged"]) {
      assert(key in tool.inputSchema.properties, key);
    }
  }
});

test("search ANDs filters and searches received text, recipient OR group, read state and dates", async () => {
  const { invoke, queries, opened } = fixture();
  const result = await invoke("search_mail", {
    folder: "Receipts", from: "store", to: "nick", cc: "team", bcc: "group", recipient: "nick@",
    keyword: "invoice", body: "total", subject: "payment", unread: true, flagged: false,
    since: "2024-02-29", before: "2024-03-01", limit: 1,
  });
  assert.deepEqual(opened, ["Receipts"]);
  assert.deepEqual(queries, [{
    uid: "3:9", from: "store", to: "nick", cc: "team", bcc: "group",
    or: [{ to: "nick@" }, { cc: "nick@" }, { bcc: "nick@" }], text: "invoice", body: "total", subject: "payment",
    seen: false, flagged: false, since: new Date("2024-02-29"), before: new Date("2024-03-01"),
  }]);
  assert("nextBeforeUid" in result && "messages" in result);
  assert.equal(result.uidValidity, "9");
  assert.equal(result.folder, "Receipts");
  assert.equal(result.visibleFolderSize, 3);
  assert.equal(result.nextBeforeUid, 8);
  assert.deepEqual(result.messages[0], {
    uid: 8, from: "b@example.com", senderName: "Sender 8", subject: "First", date: "2026-01-02T00:00:00.000Z",
    seen: true, flagged: true, size: 25, to: ["nick@example.com"], cc: ["team@example.com"], bcc: [], recipientsTruncated: false,
  });
});

test("single-folder search and summary continuations detect reused UIDs before reading a rebuilt folder", async () => {
  for (const name of ["search_mail", "summarize_senders"]) {
    const { state, queries, invoke } = fixture();
    assert.ok("uidValidity" in queryTools.find(tool => tool.name === name)!.inputSchema.properties);
    const first = await invoke(name, { limit: 1 });
    assert("nextBeforeUid" in first && first.nextBeforeUid);
    const next = { beforeUid: first.nextBeforeUid, uidValidity: first.uidValidity };
    const second = await invoke(name, next);
    assert("uidValidity" in second && second.uidValidity === first.uidValidity);
    state.uidValidity++;
    const searchCount = queries.length;
    await assert.rejects(invoke(name, next), /UID validity changed.*first page/);
    assert.equal(queries.length, searchCount);
    assert.throws(() => prepareQuery(name, {...next,uidValidity:"0"}), /Invalid uidValidity/);
    const legacy = await invoke(name, { beforeUid: next.beforeUid });
    assert("uidValidity" in legacy && legacy.uidValidity === state.uidValidity.toString());
  }
});

test("sender summary supports the same optional folder and page filters", async () => {
  const { invoke, queries } = fixture();
  const result = await invoke("summarize_senders", { folder: "Receipts", recipient: "nick", seen: true, unread: false, limit: 2 });
  assert("senders" in result);
  assert.equal(result.folder, "Receipts");
  assert.equal(result.countScope, "this page");
  assert.deepEqual(result.senders.map(group => group.from), ["a@example.com", "b@example.com"]);
  assert.equal(queries[0].seen, true);
});

test("invalid dates, states, filters, combinations and cursors fail before mailbox access", () => {
  for (const args of [
    { recipient: "x\ny" }, { body: "" }, { keyword: "x".repeat(201) }, { flagged: 0 },
    { seen: false, unread: false }, { seen: true, unread: true }, { since: "2026-02-30" },
    { since: "2026-03-01", before: "2026-02-01" }, { folder: "\0" }, { cursor: "???" },
    { limit: 101 }, { beforeUid: 123 }, { sortBy: "from" }, { direction: null }, { arbitrary: false },
  ]) assert.throws(() => prepareQuery("sort_mail", args));
  assert.throws(() => prepareQuery("search_mail", { cursor: "123" }));
  assert.throws(() => prepareQuery("summarize_senders", { limit: 201 }));
});

test("sorts the full matching set in both directions before applying the page limit", async () => {
  const { sort } = fixture();
  const orders = {
    date: [[5, 8, 3], [3, 8, 5]], sender: [[5, 8, 3], [3, 8, 5]],
    subject: [[3, 8, 5], [5, 3, 8]], size: [[3, 8, 5], [5, 8, 3]],
  };
  for (const [sortBy, sequences] of Object.entries(orders)) {
    for (const [index, direction] of ["asc", "desc"].entries()) {
      const first = await sort({ sortBy, direction, limit: 1 });
      assert.equal(first.totalMatching, 3);
      assert.deepEqual(first.messages.map(row => row.uid), sequences[index].slice(0, 1));
      assert.ok(first.nextCursor);
      const rest = await sort({ sortBy, direction, cursor: first.nextCursor });
      assert.deepEqual(rest.messages.map(row => row.uid), sequences[index].slice(1));
      assert.equal(rest.nextCursor, null);
    }
  }
});

test("cursor fixes upper UID, rejects changed options, UID validity, or vanished anchor", async () => {
  const { sort, state, rows, queries } = fixture();
  const first = await sort({ keyword: "receipt", limit: 1 });
  rows.push(message(30, "new", "a", 1, 2));
  state.uidNext = 31;
  state.exists++;
  const next = await sort({ keyword: "receipt", cursor: first.nextCursor });
  assert.equal(queries.at(-1)?.uid, "1:9");
  assert.deepEqual(next.messages.map(row => row.uid), [8, 5]);
  for (const args of [{ keyword: "other" }, { folder: "Trash" }, { sortBy: "size" }, { direction: "asc" }]) {
    await assert.rejects(sort({ ...args, cursor: first.nextCursor }), /Invalid sort cursor/);
  }
  state.uidValidity++;
  await assert.rejects(sort({ keyword: "receipt", cursor: first.nextCursor }), /UID validity changed/);
  state.uidValidity--;
  rows.splice(0, 1);
  await assert.rejects(sort({ keyword: "receipt", cursor: first.nextCursor }), /no longer matches/);
});

test("sorts missing keys last and keeps UID tie order stable in each direction", async () => {
  const rows = [...examples, { seq: 9, uid: 9 }, { seq: 2, uid: 2 }];
  const { sort } = fixture(rows);
  for (const direction of ["asc", "desc"]) {
    const result = await sort({ sortBy: "size", direction });
    assert.deepEqual(result.messages.slice(-2).map(message => message.uid), [2, 9]);
  }
  const empty = await fixture([]).sort({});
  assert.deepEqual(empty.messages, []);
  assert.equal(empty.nextCursor, null);
});

test("large searches are rejected before any metadata fetch using ESEARCH counts or UID limits", async () => {
  const counting = fixture([], {
    capabilities: new Map([["ESEARCH", true]]),
    search: async (_query: unknown, options: unknown) => {
      assert.deepEqual(options, { uid: true, returnOptions: ["COUNT"] });
      return { count: 5199 };
    },
  });
  counting.state.exists = 21000;
  await assert.rejects(counting.sort({}), /Narrow the sort/);
  assert.deepEqual(counting.fetches, []);

  const fallback = fixture([], { search: async () => Array.from({ length: 1001 }, (_, n) => n + 1) });
  fallback.state.exists = 2000;
  await assert.rejects(fallback.sort({}), /Narrow the sort/);
  assert.deepEqual(fallback.fetches, []);
});

test("non-ESEARCH folders span bounded sequence searches before the global comparison", async () => {
  const ranges: string[] = [];
  const { sort, state } = fixture([...examples], {
    search: async (query: SearchObject) => {
      ranges.push(String(query.seq));
      return query.seq === "1:10000" ? [3, 5] : [8];
    },
  });
  state.exists = 12500;
  const result = await sort({ sortBy: "size" });
  assert.deepEqual(ranges, ["1:10000", "10001:12500"]);
  assert.deepEqual(result.messages.map(row => row.uid), [5, 8, 3]);
});
