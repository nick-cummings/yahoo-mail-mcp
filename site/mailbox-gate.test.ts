import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { MailDiagnostic } from "../shared/diagnostics.ts";
import { loadCredentials, saveCredentials } from "./vault.ts";
import { testDatabase } from "./test-fixture.ts";
import {
  acquireMailbox, finishMailbox, INITIAL_COOLDOWN_MS, LEASE_MS, LOGIN_INTERVAL_MS,
  mailboxGateKey, mailboxGateStatus, MAX_COOLDOWN_MS, type Admission,
} from "./mailbox-gate.ts";

const t0 = Date.UTC(2026, 0, 2);
const key = "sample-key";
const busy: MailDiagnostic = {
  code: "rate_limited", stage: "connect", operationStarted: false, providerSignal: "ETHROTTLE",
  recovery: "wait", cooldownRecommended: true,
};
const badPassword: MailDiagnostic = {
  code: "authentication_rejected", stage: "connect", operationStarted: false,
  providerSignal: "AUTHENTICATIONFAILED", recovery: "check_credentials", cooldownRecommended: false,
};

function setup() {
  const { sql } = testDatabase();
  return { db: () => testDatabase(sql).DB, sql };
}

function lease(result: Admission) {
  assert.ok(result.acquired);
  return result.lease;
}

function denied(result: Admission) {
  assert.ok(!result.acquired);
  return result;
}

test("concurrent admissions grant exactly one start across independent bindings; passive status allocates no row", async () => {
  const {db, sql} = setup();
  assert.equal((await mailboxGateStatus(db(), key, t0)).state, "unknown");
  assert.equal(sql.prepare("SELECT count(*) AS n FROM mailbox_gate").get()!.n, 0);
  const modes = ["verify", "read", "write"] as const;
  const starts = await Promise.all(Array.from({length: 30}, (_, i) => acquireMailbox(db(), key, modes[i % 3], t0)));
  assert.equal(starts.filter(start => start.acquired).length, 1);
  assert.ok(starts.filter(start => !start.acquired).every(start => start.code === "SESSION_IN_USE"));
  assert.equal((await mailboxGateStatus(db(), key, t0)).leaseExpiresAt, new Date(t0 + LEASE_MS).toISOString());
  assert.ok((await acquireMailbox(db(), "independent", "read", t0)).acquired);
  const holder = lease(starts.find(start => start.acquired)!);
  const finished = await finishMailbox(db(), holder, {kind:"success"}, t0 + 50);
  assert.equal(finished.lastSuccessAt, new Date(t0 + 50).toISOString());
  assert.equal(denied(await acquireMailbox(db(), key, "read", t0 + LOGIN_INTERVAL_MS - 1)).code, "LOGIN_PACED");
  assert.ok((await acquireMailbox(db(), key, "read", t0 + LOGIN_INTERVAL_MS)).acquired);
  sql.close();
});

test("cooldowns back off to a cap across callers; only one recovery reader is admitted and success resets the policy", async () => {
  const {db, sql} = setup();
  let now = t0;
  for (let i = 0; i < 7; i++) {
    const concurrentReads = await Promise.all([acquireMailbox(db(),key,"read",now), acquireMailbox(db(),key,"verify",now)]);
    assert.equal(concurrentReads.filter(read => read.acquired).length,1);
    const current = lease(concurrentReads.find(read => read.acquired)!);
    const cooled = await finishMailbox(db(),current,{kind:"failure",error:busy},now + 1);
    const expiry = now + 1 + Math.min(INITIAL_COOLDOWN_MS * 2 ** i, MAX_COOLDOWN_MS);
    assert.equal(cooled.earliestRetryAt, new Date(expiry).toISOString());
    assert.equal(cooled.lastFailure?.providerSignal,"ETHROTTLE");
    for (const mode of ["verify","read","write"] as const) {
      const refused = denied(await acquireMailbox(db(),key,mode,expiry - 1));
      assert.equal(refused.code,"COOLDOWN");
      assert.equal(refused.retryAt,new Date(expiry).toISOString());
    }
    assert.equal(denied(await acquireMailbox(db(),key,"write",expiry)).code,"READ_PROBE_REQUIRED");
    assert.equal((await mailboxGateStatus(db(),key,expiry)).state,"read_probe_required");
    now=expiry;
  }
  const recover = lease(await acquireMailbox(db(),key,"read",now));
  assert.equal((await finishMailbox(db(),recover,{kind:"success"},now + 1)).lastFailure?.code, "rate_limited");
  now += LOGIN_INTERVAL_MS;
  const write = lease(await acquireMailbox(db(),key,"write",now));
  const reset = await finishMailbox(db(),write,{kind:"failure",error:busy},now + 1);
  assert.equal(reset.cooldownUntil,new Date(now + 1 + INITIAL_COOLDOWN_MS).toISOString());
  sql.close();
});

test("an unknown relay outcome holds the lease through the relay deadline and outdated completion cannot overwrite a new attempt", async () => {
  const {db,sql} = setup();
  const first = lease(await acquireMailbox(db(),key,"write",t0));
  const lost = await finishMailbox(db(),first,{kind:"unknown"}, t0+48_000);
  assert.equal(lost.activeSession,true);
  assert.equal(lost.lastFailure?.operationStarted,null);
  assert.equal(lost.lastFailure?.recovery,"verify_before_retry");
  assert.equal(lost.lastSuccessAt,null);
  assert.equal(denied(await acquireMailbox(db(),key,"verify",t0+60_000)).code,"SESSION_IN_USE");
  assert.equal(denied(await acquireMailbox(db(),key,"read",t0+LEASE_MS-1)).code,"SESSION_IN_USE");
  const second = lease(await acquireMailbox(db(),key,"read",t0+LEASE_MS));
  const stale = await finishMailbox(db(),first,{kind:"failure",error:badPassword},t0+LEASE_MS+1);
  assert.equal(stale.state,"in_use");
  assert.equal(stale.lastFailure?.code,"relay_outcome_unknown");
  assert.equal((await finishMailbox(db(),second,{kind:"success"},t0+LEASE_MS+3)).activeSession,false);
  sql.close();
});

test("unused, validation and uncertain recovery requests cannot authorize writes", async () => {
  const {db,sql} = setup();
  const initial = lease(await acquireMailbox(db(),key,"read",t0));
  await finishMailbox(db(),initial,{kind:"failure",error:busy},t0);
  const now = t0 + INITIAL_COOLDOWN_MS;
  const unused = lease(await acquireMailbox(db(),key,"read",now));
  assert.equal((await finishMailbox(db(),unused,{kind:"unused"},now)).state,"read_probe_required");
  const invalid = lease(await acquireMailbox(db(),key,"read",now));
  const error: MailDiagnostic = {code:"invalid_input",stage:"validation",operationStarted:false,recovery:"correct_input",providerSignal:null,cooldownRecommended:false};
  const observed=await finishMailbox(db(),invalid,{kind:"failure",error},now);
  assert.equal(observed.lastFailure?.code,"rate_limited");
  const interrupted = lease(await acquireMailbox(db(),key,"read",now));
  const lost=await finishMailbox(db(),interrupted,{kind:"unknown"},now+40_000);
  assert.equal(lost.lastFailure?.recovery,"retry_read");
  assert.equal(denied(await acquireMailbox(db(),key,"write",now+LEASE_MS)).code,"READ_PROBE_REQUIRED");
  sql.close();
});

test("explicit auth rejection requires verification; failed proposed replacement does not invalidate saved credentials", async () => {
  const {db,sql} = setup();
  const original = lease(await acquireMailbox(db(),key,"verify",t0));
  await finishMailbox(db(),original,{kind:"success"},t0);
  const now=t0+LOGIN_INTERVAL_MS;
  const replacement=lease(await acquireMailbox(db(),key,"verify",now));
  const kept=await finishMailbox(db(),replacement,{kind:"failure",error:badPassword,preserveCredentials:true},now+5);
  assert.equal(kept.lastSuccessAt,new Date(t0).toISOString());
  assert.equal(kept.lastFailure,null);
  const retried=lease(await acquireMailbox(db(),key,"read",now+LOGIN_INTERVAL_MS));
  const blocked=await finishMailbox(db(),retried,{kind:"failure",error:badPassword},now+LOGIN_INTERVAL_MS+5);
  assert.equal(blocked.state,"reconnect_required");
  assert.equal(denied(await acquireMailbox(db(),key,"read",now+2*LOGIN_INTERVAL_MS)).code,"RECONNECT_REQUIRED");
  assert.equal(denied(await acquireMailbox(db(),key,"write",now+2*LOGIN_INTERVAL_MS)).code,"RECONNECT_REQUIRED");
  const verified=lease(await acquireMailbox(db(),key,"verify",now+2*LOGIN_INTERVAL_MS));
  await finishMailbox(db(),verified,{kind:"success"},now+2*LOGIN_INTERVAL_MS+5);
  assert.ok((await acquireMailbox(db(),key,"write",now+3*LOGIN_INTERVAL_MS)).acquired);
  sql.close();
});

test("a folder-specific command limit is recorded without closing other folders or starting a cooldown", async () => {
  const {db,sql} = setup();
  const request=lease(await acquireMailbox(db(),key,"read",t0));
  const error: MailDiagnostic = {code:"command_limit",stage:"operation",recovery:"verify_folder",providerSignal:"LIMIT",operationStarted:true,cooldownRecommended:false};
  const status=await finishMailbox(db(),request,{kind:"failure",error},t0 + 10);
  assert.equal(status.cooldownUntil,null);
  assert.equal(status.lastFailure?.operationStarted,true);
  assert.equal(status.lastFailure?.recovery,"verify_folder");
  assert.equal((await mailboxGateStatus(db(),key,t0+LOGIN_INTERVAL_MS)).state,"last_request_failed");
  assert.ok((await acquireMailbox(db(),key,"read",t0+LOGIN_INTERVAL_MS)).acquired);
  sql.close();
});

test("mailbox keys link different chats for the same normalized address without storing the address", async () => {
  const secret=randomBytes(32).toString("base64");
  const key=await mailboxGateKey(secret,"Nick@Example.org");
  assert.match(key,/^[a-f0-9]{64}$/);
  assert.equal(key,await mailboxGateKey(secret," nick@example.org "));
  assert.notEqual(key,await mailboxGateKey(secret,"else@example.org"));
  assert.notEqual(key,await mailboxGateKey(randomBytes(32).toString("base64"),"nick@example.org"));
});

test("existing encrypted credentials still open after applying the coordination migration", async () => {
  const sql = new DatabaseSync(":memory:");
  const migration = (name: string) => readFileSync(new URL("../drizzle/" + name + ".sql", import.meta.url), "utf8");
  sql.exec(migration("0000_yahoo_credentials"));
  const { DB } = testDatabase(sql);
  const secret = randomBytes(32).toString("base64");
  await saveCredentials(DB, secret, "owner", "one@example.org", "test-app-password");
  const before = sql.prepare("SELECT * FROM yahoo_credentials").get();
  sql.exec(migration("0001_mailbox_gate"));
  assert.deepEqual(sql.prepare("SELECT * FROM yahoo_credentials").get(), before);
  assert.deepEqual(await loadCredentials(DB, secret, "owner"), {
    YAHOO_EMAIL: "one@example.org", YAHOO_APP_PASSWORD: "test-app-password",
  });
  assert.equal((await mailboxGateStatus(DB, key)).state, "unknown");
  sql.close();
});

test("successful Yahoo download followed by local processing failure clears the read probe and records both outcomes", async () => {
  const { db, sql } = setup();
  const first = lease(await acquireMailbox(db(), key, "read", t0));
  await finishMailbox(db(), first, { kind: "failure", error: busy }, t0 + 1);
  const now = t0 + 1 + INITIAL_COOLDOWN_MS;
  const recovery = lease(await acquireMailbox(db(), key, "read", now));
  const processing: MailDiagnostic = {
    code: "processing_failed", stage: "processing", operationStarted: true, recovery: "retry_read",
    providerSignal: null, cooldownRecommended: false,
  };
  const observed = await finishMailbox(db(), recovery, { kind: "failure", error: processing }, now + 2500);
  assert.equal(observed.cooldownUntil, null);
  assert.equal(observed.lastSuccessAt, new Date(now + 2500).toISOString());
  assert.equal(observed.lastFailure?.at, observed.lastSuccessAt);
  assert.equal(observed.lastFailure?.stage, "processing");
  assert.equal(observed.state, "last_request_failed");
  assert.ok((await acquireMailbox(db(), key, "write", now + 2500)).acquired);
  sql.close();
});
