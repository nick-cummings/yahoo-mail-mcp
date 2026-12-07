import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { clearCredentials, hasCredentials, loadCredentials, normalizeCredentials, saveCredentials, type VaultDB } from "./vault.ts";

const samplePassword = "abcD Efgh ijkl mnop";

function fixture() {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(new URL("../drizzle/0000_yahoo_credentials.sql", import.meta.url), "utf8"));
  const driver = {
    prepare(sql: string) {
      const statement = db.prepare(sql);
      let bound: string[] = [];
      return {
        bind(...values: string[]) { bound = values; return this; },
        async first<T>() { return (statement.get(...bound) as T | undefined) ?? null; },
        async run() { return statement.run(...bound); },
      };
    },
  } satisfies VaultDB;
  return { db, driver, key: Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64") };
}

test("normalize Yahoo-hosted email and a grouped app password", () => {
  assert.deepEqual(normalizeCredentials(" Example+mail@My-Domain.Example ", samplePassword), {
    YAHOO_EMAIL: "example+mail@my-domain.example", YAHOO_APP_PASSWORD: "abcDEfghijklmnop",
  });
  for (const email of ["", "a @example.com", ".a@example.com", "a..b@example.com", "a@-bad.com", "a@b@c.net", null]) {
    assert.throws(() => normalizeCredentials(email, samplePassword));
  }
  for (const password of ["", "hi", "a".repeat(130), null, "aaa\x00bbbbccccdddd"]) {
    assert.throws(() => normalizeCredentials("example@yahoo.com", password));
  }
});

test("encrypted credentials use separate rows per owner and a fresh nonce for every replacement", async t => {
  const { db, driver, key } = fixture();
  t.after(() => db.close());
  assert.equal(await hasCredentials(driver, "a"), false);
  assert.equal(await loadCredentials(driver, key, "a"), null);
  await saveCredentials(driver, key, "a", "EXAMPLE@yahoo.com", samplePassword);
  const first = db.prepare("SELECT * FROM yahoo_credentials WHERE owner_id='a'").get()!;
  assert.equal(first.owner_id, "a");
  assert.deepEqual(Object.keys(first).sort(), ["ciphertext", "iv", "owner_id"]);
  assert.equal(Buffer.from(first.iv as string, "base64").length, 12);
  assert.equal(JSON.stringify(first).includes("example@yahoo.com"), false);
  assert.equal(JSON.stringify(first).includes("abcDEfghijklmnop"), false);
  await saveCredentials(driver, key, "a", "EXAMPLE@yahoo.com", samplePassword);
  const second = db.prepare("SELECT * FROM yahoo_credentials WHERE owner_id='a'").get()!;
  assert.notEqual(second.iv, first.iv);
  assert.notEqual(second.ciphertext, first.ciphertext);
  assert.deepEqual(await loadCredentials(driver, key, "a"), normalizeCredentials("example@yahoo.com", samplePassword));
  await saveCredentials(driver, key, "b", "other@example.com", samplePassword);
  assert.equal(await hasCredentials(driver, "a"), true);
  await clearCredentials(driver, "a");
  await clearCredentials(driver, "a");
  assert.equal(await loadCredentials(driver, key, "a"), null);
  assert.equal((await loadCredentials(driver, key, "b"))?.YAHOO_EMAIL, "other@example.com");
});

test("reject swapped owners, damaged ciphertext and wrong encryption keys", async t => {
  const { db, driver, key } = fixture();
  t.after(() => db.close());
  await saveCredentials(driver, key, "owner-A", "example@yahoo.com", samplePassword);
  db.exec("INSERT INTO yahoo_credentials SELECT 'owner-B', iv, ciphertext FROM yahoo_credentials WHERE owner_id='owner-A'");
  await assert.rejects(loadCredentials(driver, key, "owner-B"), /could not be opened/);
  await assert.rejects(loadCredentials(driver, Buffer.alloc(32).toString("base64"), "owner-A"), /could not be opened/);
  db.exec("UPDATE yahoo_credentials SET ciphertext = 'AQIDBA==' WHERE owner_id='owner-A'");
  await assert.rejects(loadCredentials(driver, key, "owner-A"), /could not be opened/);
  await assert.rejects(saveCredentials(driver, "invalid", "owner-A", "example@yahoo.com", samplePassword), /encryption/);
  for (const userId of ["", "  ", "a\u0000b"]) {
    await assert.rejects(clearCredentials(driver, userId), /Sign in/);
    await assert.rejects(hasCredentials(driver, userId), /Sign in/);
  }
});
