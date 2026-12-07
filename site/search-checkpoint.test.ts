import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { dropCheckpoint, getCheckpoint, latestCheckpoint, saveCheckpoint, type Search } from "./search-checkpoint.ts";
import { testDatabase } from "./test-fixture.ts";
import { base64, vaultKey } from "./vault.ts";

const start = Date.UTC(2026, 1, 1);
const day = 24 * 60 * 60 * 1000;
const search: Search = { name: "search_mail", args: { from: "private@example.org", subject: "invoice", beforeUid: 87 } };

function setup() {
  const { DB, sql } = testDatabase();
  const context = { owner: "alice", key: "mailbox-one", db: DB, secret: randomBytes(32).toString("base64") };
  return { context, sql };
}

test("only encrypted query data is stored, and lookup, listing and deletion are owner- and mailbox-scoped", async () => {
  const { context, sql } = setup();
  const first = await saveCheckpoint(context, search, start);
  const second = await saveCheckpoint(context, search, start);
  assert.ok(first && second && first !== second);
  const rows = sql.prepare("SELECT * FROM search_checkpoint ORDER BY rowid").all();
  assert.notEqual(rows[0].iv, rows[1].iv);
  assert.notEqual(rows[0].ciphertext, rows[1].ciphertext);
  assert.doesNotMatch(JSON.stringify(rows), /private@example\.org|invoice|"search_mail"/);
  assert.deepEqual(await getCheckpoint(context, first, start), search);
  for (const stranger of [{ ...context, key: "other-mailbox" }, { ...context, owner: "bob" }]) {
    assert.equal(await getCheckpoint(stranger, first, start), null);
    assert.equal(await latestCheckpoint(stranger, start), null);
    await dropCheckpoint(stranger, first);
  }
  assert.deepEqual(await getCheckpoint(context, first, start), search);
  assert.deepEqual(await latestCheckpoint(context, start), { resumeId: second, expiresAt: new Date(start + day).toISOString() });
  await dropCheckpoint(context, second);
  assert.equal((await latestCheckpoint(context, start))?.resumeId, first);
  sql.close();
});

test("checkpoints expire at precisely 24 hours and a later write prunes expired rows for every owner", async () => {
  const { context, sql } = setup();
  const id = await saveCheckpoint(context, search, start);
  assert.ok(id);
  assert.deepEqual(await getCheckpoint(context, id, start + day - 1), search);
  assert.equal(await getCheckpoint(context, id, start + day), null);
  assert.equal(await latestCheckpoint(context, start + day), null);
  const other = { ...context, owner: "bob" };
  await saveCheckpoint(other, search, start + day);
  assert.equal(sql.prepare("SELECT count(*) AS n FROM search_checkpoint WHERE owner_id=?").get(context.owner)?.n, 0);
  assert.equal(sql.prepare("SELECT count(*) AS n FROM search_checkpoint").get()?.n, 1);
  sql.close();
});

test("simultaneous inserts atomically retain eight per owner and leave an independent owner's unexpired search intact", async () => {
  const { context, sql } = setup();
  const other = { ...context, owner: "bob" };
  const foreign = await saveCheckpoint(other, search, start);
  assert.ok(foreign);
  const ids = await Promise.all(Array.from({ length: 15 }, (_, i) => saveCheckpoint(context, search, start + i + 1)));
  for (let i = 0; i < ids.length; i++) {
    assert.ok(ids[i]);
    assert.deepEqual(await getCheckpoint(context, ids[i]!, start + 16), i < 7 ? null : search);
  }
  assert.equal((await latestCheckpoint(context, start + 16))?.resumeId, ids.at(-1));
  assert.deepEqual(await getCheckpoint(other, foreign, start + 16), search);
  sql.close();
});

test("only per-tool search arguments with permitted types and sizes can be saved", async () => {
  const { context, sql } = setup();
  const invalid: Search[] = [
    { name: "delete_mail", args: {} },
    { name: "search_mail", args: { password: "sensitive" } },
    { name: "search_mail", args: { keyword: { password: "sensitive" } } },
    { name: "search_mail", args: { before: "any time" } },
    { name: "search_mail", args: { beforeUid: -1 } },
    { name: "search_mail", args: { flagged: 1 } },
    { name: "sort_mail", args: { sortBy: "thread" } },
    { name: "search_mail_folders", args: { folder: "INBOX" } },
    { name: "search_mail_folders", args: { folders: ["INBOX","INBOX"] } },
    { name: "search_mail_folders", args: { folders: ["z".repeat(256)] } },
    { name: "search_mail_folders", args: { folders: [{ subject: "unsafe" }] } },
    { name: "search_mail_folders", args: { folders: Array.from({length:51}, (_,i) => "F" + i) } },
    { name: "summarize_senders", args: { subject:"z".repeat(201) } },
  ];
  for (const value of invalid) assert.equal(await saveCheckpoint(context, value, start), null);
  assert.equal(sql.prepare("SELECT count(*) AS n FROM search_checkpoint").get()?.n, 0);
  for (const value of [
    search, { name: "sort_mail", args: { sortBy: "size", direction: "asc", cursor: "opaque" } },
    { name: "search_mail_folders", args: { folders: ["INBOX","Archive"], flagged: false } },
    { name: "summarize_senders", args: { beforeUid: 123, since: "2026-01-01", recipient: "example.org", limit: 200 } },
  ] satisfies Search[]) {
    const id = await saveCheckpoint(context, value, start);
    assert.ok(id);
    assert.deepEqual(await getCheckpoint(context, id, start), value);
  }
  sql.close();
});

test("altered ciphertext, key, row identity or expiry cannot open a saved query", async () => {
  const { context, sql } = setup();
  const id = await saveCheckpoint(context, search, start);
  assert.ok(id);
  const opened = /Saved search could not be opened/;
  await assert.rejects(getCheckpoint({ ...context, secret: randomBytes(32).toString("base64") }, id, start), opened);
  const replacement = crypto.randomUUID();
  sql.prepare("UPDATE search_checkpoint SET id=? WHERE id=?").run(replacement, id);
  await assert.rejects(getCheckpoint(context, replacement, start), opened);
  sql.prepare("UPDATE search_checkpoint SET owner_id=?,id=?").run("bob", id);
  await assert.rejects(getCheckpoint({ ...context, owner:"bob" }, id, start), opened);
  sql.prepare("UPDATE search_checkpoint SET owner_id=?,mailbox_key=?").run(context.owner,"wrong-mailbox");
  await assert.rejects(getCheckpoint({ ...context, key:"wrong-mailbox" }, id, start), opened);
  sql.prepare("UPDATE search_checkpoint SET mailbox_key=?,expires_at=expires_at+1").run(context.key);
  await assert.rejects(getCheckpoint(context, id, start), opened);
  sql.prepare("UPDATE search_checkpoint SET expires_at=expires_at-1,ciphertext=?").run("AA==");
  await assert.rejects(getCheckpoint(context, id, start), opened);
  sql.close();
});

test("authenticated but unsupported stored requests cannot be replayed", async () => {
  const { context, sql } = setup();
  const id = await saveCheckpoint(context, search, start);
  assert.ok(id);
  const encoder = new TextEncoder();
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const additionalData = encoder.encode(JSON.stringify(["yahoo-search", 1, context.owner, context.key, id, start + day]));
  const raw = encoder.encode(JSON.stringify({ name:"draft_email", args: { body:"must never replay" } }));
  const cipher = await crypto.subtle.encrypt({ name:"AES-GCM", iv, additionalData }, await vaultKey(context.secret), raw);
  sql.prepare("UPDATE search_checkpoint SET iv=?,ciphertext=? WHERE id=?")
    .run(base64(iv), base64(new Uint8Array(cipher)), id);
  await assert.rejects(getCheckpoint(context, id, start), /Saved search could not be opened/);
  sql.close();
});

test("D1 rolls back the new checkpoint when a retention write fails", async () => {
  const { context, sql } = setup();
  const id = await saveCheckpoint(context, search, start);
  assert.ok(id);
  // Arrange a storage failure during the second statement in the batch.
  sql.exec("CREATE TRIGGER fault BEFORE DELETE ON search_checkpoint BEGIN SELECT RAISE(ABORT,'fixture failure'); END;");
  await assert.rejects(saveCheckpoint(context, search, start + day), /fixture failure/);
  const rows = sql.prepare("SELECT id FROM search_checkpoint").all();
  assert.deepEqual(rows.map(row => row.id), [id]);
  sql.close();
});

test("a binding without batch support still inserts and runs both retention steps", async () => {
  const { context, sql } = setup();
  const legacy = { ...context, db: { prepare: context.db.prepare } };
  const expired = await saveCheckpoint(legacy, search, start);
  assert.ok(expired);
  for (let i = 0; i < 10; i++) await saveCheckpoint(legacy, search, start + day + i);
  assert.equal(sql.prepare("SELECT count(*) AS n FROM search_checkpoint").get()?.n, 8);
  assert.equal(sql.prepare("SELECT count(*) AS n FROM search_checkpoint WHERE id=?").get(expired)?.n, 0);
  sql.close();
});

test("an obsolete credential generation cannot write after disconnect or replacement", async () => {
  const { context, sql } = setup();
  sql.prepare("INSERT INTO yahoo_credentials VALUES (?,?,?)").run(context.owner, "first", "irrelevant");
  const generation = { ...context, credentialIv: "first" };
  const original = await saveCheckpoint(generation, search, start);
  assert.ok(original);
  sql.prepare("DELETE FROM yahoo_credentials WHERE owner_id=?").run(context.owner);
  await dropCheckpoint(context, original);
  assert.equal(await saveCheckpoint(generation, search, start), null);
  sql.prepare("INSERT INTO yahoo_credentials VALUES (?,?,?)").run("another-owner", "first", "irrelevant");
  sql.prepare("INSERT INTO yahoo_credentials VALUES (?,?,?)").run(context.owner, "second", "irrelevant");
  assert.equal(await saveCheckpoint(generation, search, start + 1), null);
  assert.equal(await latestCheckpoint(context, start + 1), null);
  assert.ok(await saveCheckpoint({ ...context, credentialIv: "second" }, search, start + 2));
  sql.close();
});
