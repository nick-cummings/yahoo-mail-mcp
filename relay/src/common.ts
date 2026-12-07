import type { ImapFlow, SearchObject } from "imapflow";
import type { MailDiagnostic } from "../../shared/diagnostics.ts";

export type MailClient = ImapFlow;
export class MailError extends Error {
  diagnostic?: MailDiagnostic;

  constructor(message: string, diagnostic?: MailDiagnostic) {
    super(message);
    this.diagnostic = diagnostic;
  }
}
export class MailboxChangedError extends MailError {}
export const MAX_UID = 4_294_967_295;

export function checkKeys(args: Record<string, unknown>, keys: readonly string[]) {
  if (!args || typeof args !== "object" || Array.isArray(args) ||
      Object.keys(args).some(key => !keys.includes(key))) {
    throw new MailError("Invalid tool arguments.");
  }
}

export function integer(value: unknown, name: string, maximum: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > maximum) {
    throw new MailError(`${name} must be an integer from 1 to ${maximum}.`);
  }
  return value;
}

export function folderName(value: unknown, defaultName?: string): string {
  if (value === undefined && defaultName !== undefined) return defaultName;
  if (typeof value !== "string" || !value.trim() || value.length > 255 || /[\u0000-\u001f\u007f-\u009f]/u.test(value)) {
    throw new MailError("Provide a folder path of 1 to 255 characters without control characters.");
  }
  return /^inbox$/i.test(value) ? "INBOX" : value;
}

export function uidValidity(value: unknown): string {
  if (typeof value !== "string" || !/^[1-9]\d{0,9}$/.test(value) || Number(value) > MAX_UID) {
    throw new MailError("Invalid uidValidity.");
  }
  return value;
}

export function selectedUids(args: Record<string, unknown>, max = 100): number[] {
  if (args.uid !== undefined && args.uids !== undefined) throw new MailError("Provide either uid or uids.");
  const values = args.uid === undefined ? args.uids : [args.uid];
  if (!Array.isArray(values) || !values.length || values.length > max) {
    throw new MailError(`Provide 1 to ${max} message UIDs.`);
  }
  const uids = values.map(uid => integer(uid, "UID", MAX_UID));
  if (new Set(uids).size !== uids.length) throw new MailError("Message UIDs must be unique.");
  return uids;
}

export function safeText(value: string | undefined, maxLength: number): string {
  return (value ?? "").replace(/[\u0000-\u001f\u007f-\u009f]/gu, " ").slice(0, maxLength);
}

export function toIso(value: string | Date | undefined): string | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isFinite(date.valueOf()) ? date.toISOString() : null;
}

export async function searchUids(client: MailClient, query: SearchObject): Promise<number[]> {
  const uids = await client.search(query, { uid: true, strict: true });
  if (!Array.isArray(uids)) throw new MailError("Yahoo could not complete the search. Try again.");
  return uids;
}
