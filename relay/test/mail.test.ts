import assert from "node:assert/strict";
import test from "node:test";
import { runWithMailClient } from "../src/mail.ts";

function fixture(overrides: Record<string, unknown> = {}) {
  const state = { readOnly: null as boolean | null, creates: [] as string[], moves: [] as number[][], queries: [] as unknown[] };
  const client = {
    capabilities: new Map([["MOVE", true]]),
    async mailboxOpen(path: string, options: { readOnly: boolean }) {
      assert.equal(path, "INBOX");
      state.readOnly = options.readOnly;
      return { uidValidity: 17n, uidNext: 25_001, exists: 13 };
    },
    async search(query: unknown, options: { uid: boolean }) {
      assert.deepEqual(options, { uid: true, strict: true });
      state.queries.push(query);
      return [24_940, 24_950, 25_000];
    },
    async fetchOne(seq: number, fields: unknown) {
      assert.equal(seq, 1);
      assert.deepEqual(fields, { uid: true });
      return { uid: 1 };
    },
    async fetchAll(uids: number[], fields: unknown, options: { uid: boolean }) {
      assert.deepEqual(fields, { uid: true, envelope: true, internalDate: true, flags: true, size: true });
      assert.deepEqual(options, { uid: true });
      return uids.map(uid => ({
        uid, envelope: { from: [{ address: "info@example.com" }], subject: "Offer " + uid },
        internalDate: new Date("2026-01-05T15:00:00Z"),
      }));
    },
    async list() { return [{ path: "Bulk", flags: new Set(["\\Junk"]) }]; },
    async mailboxCreate(path: string) { state.creates.push(path); return { path, created: true }; },
    async messageMove(uids: number[], target: string, options: { uid: boolean }) {
      assert.ok(["Cleanup Review", "Bulk"].includes(target));
      assert.deepEqual(options, { uid: true });
      state.moves.push(uids);
      return { uidMap: new Map(uids.map(uid => [uid, uid + 1])) };
    },
    ...overrides,
  } as unknown as Parameters<typeof runWithMailClient>[0];
  return { state, run: (name: string, args: Record<string, unknown>) => runWithMailClient(client, name, args) };
}

test("search uses a bounded UID window, returns newest first and a continuation", async () => {
  const { run, state } = fixture();
  const result = await run("search_mail", { limit: 2, from: "business", before: "2026-02-01" });
  assert.equal(state.readOnly, true);
  assert.deepEqual(state.queries, [{ from: "business", before: new Date("2026-02-01T00:00:00Z"), uid: "15001:25000" }]);
  assert("messages" in result && "nextBeforeUid" in result);
  assert.deepEqual(result.messages.map(message => message.uid), [25_000, 24_950]);
  assert.equal(result.nextBeforeUid, 24_950);
  assert.equal(result.uidValidity, "17");
});

test("an empty high UID window still leads to older matching mail; at UID 1 pagination ends", async () => {
  const { run } = fixture({ search: async () => [] });
  const result = await run("search_mail", {});
  assert("messages" in result && "nextBeforeUid" in result);
  assert.equal(result.nextBeforeUid, 15_001);
  const final = await run("search_mail", { beforeUid: 2 });
  assert("messages" in final && "nextBeforeUid" in final);
  assert.equal(final.nextBeforeUid, null);
});

test("summarize counts only the messages loaded on the current page", async () => {
  const { run } = fixture();
  const result = await run("summarize_senders", { limit: 2 });
  assert("senders" in result);
  assert.equal(result.countScope, "this page");
  assert.deepEqual(result.senders, [{ from: "info@example.com", count: 2, exampleSubjects: ["Offer 25000", "Offer 24950"] }]);
});

test("refuse invalid arguments before selecting a mailbox", async () => {
  const { run, state } = fixture();
  for (const args of [{ from: "\n" }, { before: "2025-02-29" }, { limit: 101 }, { since: "2026-01-01", before: "2026-01-01" }, { criteria: "ALL" }]) {
    await assert.rejects(run("search_mail", args));
  }
  for (const args of [{ uids: [1, 1], uidValidity: "17" }, { uids: ["*"], uidValidity: "17" }, { uids: [1], uidValidity: 17 }]) {
    await assert.rejects(run("move_to_review", args));
  }
  assert.equal(state.readOnly, null);
});

test("require same UID validity and native MOVE before creating a folder or moving", async () => {
  const stale = fixture();
  await assert.rejects(stale.run("move_to_review", { uidValidity: "16", uids: [25_000] }), /validity changed/);
  const fallback = fixture({ capabilities: new Map() });
  await assert.rejects(fallback.run("move_to_spam", { uidValidity: "17", uids: [25_000] }), /native IMAP MOVE/);
  for (const { state } of [stale, fallback]) {
    assert.deepEqual(state.moves, []);
    assert.deepEqual(state.creates, []);
  }
});

test("only move explicit UIDs found in INBOX, return missing UIDs, use discovered Junk role", async () => {
  const { run, state } = fixture();
  const result = await run("move_to_spam", { uidValidity: "17", uids: [25_000, 7] });
  assert("moved" in result);
  assert.equal(state.readOnly, false);
  assert.deepEqual(result.moved, [25_000]);
  assert.deepEqual(result.alreadyAbsent, [7]);
  assert.deepEqual(result.unconfirmed, []);
  assert.equal(result.destination, "Bulk");
  assert.deepEqual(state.moves, [[25_000]]);
  const retry = fixture({ search: async () => [] });
  const replay = await retry.run("move_to_review", { uidValidity: "17", uids: [25_000] });
  assert("alreadyAbsent" in replay);
  assert.deepEqual(replay.alreadyAbsent, [25_000]);
  assert.deepEqual(retry.state.creates, []);
  assert.deepEqual(retry.state.moves, []);
});

test("never substitute a guessed spam folder or report unknown move outcomes as success", async () => {
  const noJunk = fixture({ list: async () => [{ path: "Spam", flags: new Set() }] });
  await assert.rejects(noJunk.run("move_to_spam", { uidValidity: "17", uids: [25_000] }), /unique selectable Spam/);
  for (const move of [async () => false, async () => ({}), async () => { throw new Error("disconnect"); }]) {
    const { run, state } = fixture({ messageMove: move });
    const result = await run("move_to_review", { uidValidity: "17", uids: [25_000] });
    assert("moved" in result);
    assert.deepEqual(result.moved, []);
    assert.deepEqual(result.unconfirmed, [25_000]);
    assert.deepEqual(state.creates, ["Cleanup Review"]);
  }
});

test("pagination stops at Yahoo's oldest visible UID even when older messages exist on the web", async () => {
  const { run, state } = fixture({ fetchOne: async () => ({ uid: 23_000 }), search: async () => [] });
  const result = await run("search_mail", { beforeUid: 10_000 });
  assert("messages" in result && "nextBeforeUid" in result);
  assert.equal(result.oldestVisibleUid, 23_000);
  assert.equal(result.nextBeforeUid, null);
  assert.equal(result.scannedUidRange, null);
  assert.deepEqual(state.queries, []);
});
