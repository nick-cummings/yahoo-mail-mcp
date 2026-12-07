import type { MailDiagnostic } from "../shared/diagnostics.ts";
import type { VaultDB } from "./vault.ts";

// The Site stops waiting after 48s, but Vercel may run the relay for 60s.
// An unacknowledged call keeps its lease until the relay must have finished.
export const LEASE_MS = 90_000;
export const LOGIN_INTERVAL_MS = 2_000;
export const INITIAL_COOLDOWN_MS = 120_000;
export const MAX_COOLDOWN_MS = 30 * 60_000;

type Mode = "read" | "write" | "verify";
export type MailboxLease = { key: string; token: string; mode: Mode };
type Denial = "SESSION_IN_USE" | "LOGIN_PACED" | "COOLDOWN" | "READ_PROBE_REQUIRED" | "RECONNECT_REQUIRED";
export type Admission =
  | { acquired: true; lease: MailboxLease }
  | { acquired: false; code: Denial; retryAt: string | null };

interface Row {
  lease_token: string | null;
  lease_expires_at: number | null;
  last_start_at: number | null;
  cooldown_count: number;
  cooldown_until: number | null;
  auth_blocked: number;
  last_success_at: number | null;
  last_failure_at: number | null;
  last_failure_code: string | null;
  last_failure_stage: string | null;
  last_failure_started: number | null;
  last_failure_signal: string | null;
  last_failure_recovery: MailDiagnostic["recovery"] | null;
}

export interface GateStatus {
  state: "unknown" | "ready" | "in_use" | "paced" | "cooldown" | "read_probe_required" | "reconnect_required" | "last_request_failed";
  activeSession: boolean;
  leaseExpiresAt: string | null;
  cooldownUntil: string | null;
  earliestRetryAt: string | null;
  lastSuccessAt: string | null;
  lastFailure: { at: string; code: string; stage: string; operationStarted: boolean | null; providerSignal: string | null; recovery: MailDiagnostic["recovery"] | null } | null;
}

const encoder = new TextEncoder();

export async function mailboxGateKey(secretBase64: string, email: string): Promise<string> {
  const secret = Uint8Array.from(atob(secretBase64), char => char.charCodeAt(0));
  const material = await crypto.subtle.importKey("raw", secret, "HKDF", false, ["deriveKey"]);
  const key = await crypto.subtle.deriveKey({
    name: "HKDF", hash: "SHA-256", salt: encoder.encode("yahoo-mail-assistant"),
    info: encoder.encode("mailbox gate identity v1"),
  }, material, { name: "HMAC", hash: "SHA-256", length: 256 }, false, ["sign"]);
  const id = await crypto.subtle.sign("HMAC", key, encoder.encode(email.trim().toLowerCase()));
  return Array.from(new Uint8Array(id), byte => byte.toString(16).padStart(2, "0")).join("");
}

function iso(time: number | null | undefined) {
  return time == null ? null : new Date(time).toISOString();
}

function describe(row: Row | null, now: number): GateStatus {
  const active = !!row?.lease_token && (row.lease_expires_at ?? 0) > now;
  const pacedUntil = row?.last_start_at == null ? 0 : row.last_start_at + LOGIN_INTERVAL_MS;
  const cooldown = (row?.cooldown_until ?? 0) > now;
  // While another call is active its exact completion time is unknown. A brief
  // local recheck is safe (it still has to acquire a lease); leaseExpiresAt is
  // the outer bound after an upstream timeout.
  const nextCheck = active ? Math.min(row!.lease_expires_at!, now + LOGIN_INTERVAL_MS) : 0;
  const retry = Math.max(nextCheck, row?.cooldown_until ?? 0, pacedUntil);
  let state: GateStatus["state"] = "unknown";
  if (active) state = "in_use";
  else if (cooldown) state = "cooldown";
  else if (row?.auth_blocked) state = "reconnect_required";
  else if (pacedUntil > now) state = "paced";
  else if (row?.cooldown_count) state = "read_probe_required";
  else if (row?.last_failure_at != null && (row.last_success_at == null || row.last_failure_at >= row.last_success_at)) state = "last_request_failed";
  else if (row?.last_success_at != null) state = "ready";

  return {
    state, activeSession: active, leaseExpiresAt: active ? iso(row!.lease_expires_at) : null,
    cooldownUntil: cooldown ? iso(row!.cooldown_until) : null, earliestRetryAt: retry > now ? iso(retry) : null,
    lastSuccessAt: iso(row?.last_success_at),
    lastFailure: row?.last_failure_at == null ? null : {
      at: iso(row.last_failure_at)!, code: row.last_failure_code!, stage: row.last_failure_stage!,
      operationStarted: row.last_failure_started === null ? null : Boolean(row.last_failure_started),
      providerSignal: row.last_failure_signal, recovery: row.last_failure_recovery,
    },
  };
}

export async function mailboxGateStatus(db: VaultDB, key: string, now = Date.now()) {
  const row = await db.prepare("SELECT * FROM mailbox_gate WHERE mailbox_key=?").bind(key).first<Row>();
  return describe(row, now);
}

export async function acquireMailbox(db: VaultDB, key: string, mode: Mode, now = Date.now()): Promise<Admission> {
  const token = crypto.randomUUID();
  // One statement owns the decision and the lease. A SELECT followed by an
  // unconditional UPDATE would let independent Worker instances admit two calls.
  const won = await db.prepare(`
    INSERT INTO mailbox_gate(mailbox_key,lease_token,last_start_at,lease_expires_at)
    VALUES(?1,?2,?3,?4)
    ON CONFLICT(mailbox_key) DO UPDATE SET
      lease_token=excluded.lease_token, lease_expires_at=excluded.lease_expires_at, last_start_at=excluded.last_start_at
    WHERE (lease_token IS NULL OR lease_expires_at <= excluded.last_start_at)
      AND (last_start_at IS NULL OR last_start_at <= excluded.last_start_at - ${LOGIN_INTERVAL_MS})
      AND (cooldown_until IS NULL OR cooldown_until <= excluded.last_start_at)
      AND (auth_blocked=0 OR ?5='verify') AND (cooldown_count=0 OR ?5<>'write')
    RETURNING lease_token
  `).bind(key, token, String(now), String(now + LEASE_MS), mode).first<{ lease_token: string }>();
  if (won) return { acquired: true, lease: {key, token, mode} };
  const status = await mailboxGateStatus(db, key, now);
  if (status.state === "in_use") return {acquired: false, code: "SESSION_IN_USE", retryAt: status.earliestRetryAt};
  if (status.state === "cooldown") return {acquired: false, code: "COOLDOWN", retryAt: status.cooldownUntil};
  if (status.state === "reconnect_required" && mode !== "verify") return {acquired: false, code: "RECONNECT_REQUIRED", retryAt: null};
  if (status.state === "read_probe_required" && mode === "write") return {acquired: false, code: "READ_PROBE_REQUIRED", retryAt: null};
  // A completing request may release its lease between the admission and this
  // status read. Return a brief retry rather than running an unleased request.
  return {acquired: false, code: "LOGIN_PACED", retryAt: status.earliestRetryAt ?? iso(now + LOGIN_INTERVAL_MS)};
}

type Outcome = { kind: "success" | "unused" | "unknown" }
  | { kind: "failure"; error: MailDiagnostic; preserveCredentials?: boolean };

export async function finishMailbox(db: VaultDB, lease: MailboxLease, outcome: Outcome, now = Date.now()) {
  // Never let a stale callback overwrite a newer lease or its observations.
  const release = "lease_token=NULL, lease_expires_at=NULL";
  const success = "last_success_at=?3, cooldown_count=0, cooldown_until=NULL, auth_blocked=0";
  const args = [lease.key, lease.token];
  let assignments: string;
  if (outcome.kind === "success") {
    args.push(String(now));
    assignments = release + ", " + success;
  } else if (outcome.kind === "unused" || (outcome.kind === "failure" && outcome.error.stage === "validation")) {
    assignments = release + ", last_start_at=NULL";
  } else if (outcome.kind === "unknown") {
    args.push(String(now), lease.mode === "write" ? "verify_before_retry" : "retry_read");
    assignments = "last_failure_at=?3,last_failure_code='relay_outcome_unknown',last_failure_stage='unknown',last_failure_started=NULL,last_failure_signal=NULL,last_failure_recovery=?4";
  } else if (outcome.kind === "failure") {
    const err = outcome.error;
    if (outcome.preserveCredentials && err.code === "authentication_rejected") {
      // Wrong replacement credentials do not invalidate the saved login.
      assignments = release;
    } else {
      assignments = release + ", last_failure_at=?3,last_failure_code=?4,last_failure_stage=?5,last_failure_started=NULLIF(?6,''),last_failure_signal=NULLIF(?7,''),last_failure_recovery=?8";
      args.push(String(now), err.code, err.stage, err.operationStarted === null ? "" : String(Number(err.operationStarted)), err.providerSignal ?? "", err.recovery);
      if (err.stage === "processing") {
        // Download and logout completed before local PDF processing failed.
        assignments += ", " + success;
      } else if (err.cooldownRecommended) {
        assignments += `,cooldown_until=CAST(?3 AS INTEGER)+min(${MAX_COOLDOWN_MS},${INITIAL_COOLDOWN_MS}*(1 << min(cooldown_count,4))),cooldown_count=min(cooldown_count+1,5)`;
      } else if (err.code === "authentication_rejected") {
        assignments += ", auth_blocked=1";
      }
    }
  } else {
    throw new Error("Unrecognized mailbox outcome.");
  }
  const row = await db.prepare("UPDATE mailbox_gate SET " + assignments +
    " WHERE mailbox_key=?1 AND lease_token=?2 RETURNING *")
    .bind(...args).first<Row>();
  return row ? describe(row, now) : mailboxGateStatus(db, lease.key, now);
}
