import { queryTools } from "../shared/query-tools.ts";
import { base64, bytes, vaultKey, type VaultDB } from "./vault.ts";

type InputField = {
  type: string; minLength?: number; maxLength?: number; minimum?: number; maximum?: number;
  enum?: string[]; format?: string; pattern?: string; minItems?: number; maxItems?: number; uniqueItems?: boolean; items?: InputField;
};
const schemas = new Map(queryTools.map(tool => [tool.name, tool.inputSchema]));
const encoder = new TextEncoder();
const LIFETIME_MS = 24 * 60 * 60 * 1000;
const MAX_SEARCH_BYTES = 48 * 1024;

export type Search = { name: string; args: Record<string, unknown> };
export function isSearch(name: string) { return schemas.has(name); }

export const resumeTool = {
  name: "resume_search", title: "Resume a Yahoo mail search",
  description: "Continue a saved search, sort or sender summary after a pause. Use its resumeId, or omit it to continue the most recent saved search. Checkpoints expire after 24 hours.",
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  inputSchema: { type: "object", additionalProperties: false, properties: { resumeId: { type: "string", format: "uuid" } } },
};
type Row = { id: string; iv: string; ciphertext: string; expires_at: number };
export type CheckpointContext = { db: VaultDB; secret: string; owner: string; key: string; credentialIv?: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Check the advertised field types and bounds before storing, and again before
// replay. The relay owns IMAP-specific validation such as query/cursor pairing.
function accepts(field: InputField, value: unknown): boolean {
  switch (field.type) {
    case "boolean": return typeof value === "boolean";
    case "integer":
      return typeof value === "number" && Number.isSafeInteger(value) &&
        value >= (field.minimum ?? 0) && value <= (field.maximum ?? Number.MAX_SAFE_INTEGER);
    case "string":
      return typeof value === "string" && value.length >= (field.minLength ?? 0) &&
        value.length <= (field.maxLength ?? 255) && !/[\x00-\x1f\x7f-\x9f]/.test(value) &&
        (!field.enum || field.enum.includes(value)) && (!field.pattern || new RegExp(field.pattern).test(value)) &&
        (field.format !== "date" || /^\d{4}-\d{2}-\d{2}$/.test(value));
    case "array":
      return Array.isArray(value) && value.length >= (field.minItems ?? 0) && value.length <= (field.maxItems ?? 50) &&
        (!field.uniqueItems || new Set(value).size === value.length) && !!field.items && value.every(item => accepts(field.items!, item));
    default: return false;
  }
}

function isSearchInput(value: unknown): value is Search {
  if (!isRecord(value) || typeof value.name !== "string" || !isRecord(value.args) ||
      Object.keys(value).some(key => key !== "name" && key !== "args")) return false;
  const schema = schemas.get(value.name);
  if (!schema) return false;
  const args = value.args;
  return schema.required.every(key => Object.hasOwn(args, key)) && Object.entries(args).every(([name, val]) =>
    Object.hasOwn(schema.properties, name) && accepts(schema.properties[name] as InputField, val));
}

function aad(c: CheckpointContext, id: string, expires: number) {
  return encoder.encode(JSON.stringify(["yahoo-search", 1, c.owner, c.key, id, expires]));
}

export async function latestCheckpoint(c: CheckpointContext, now: number) {
  const row = await c.db.prepare("SELECT id,expires_at FROM search_checkpoint WHERE owner_id=? AND mailbox_key=? " +
    "AND expires_at>? ORDER BY updated_at DESC,rowid DESC LIMIT 1")
    .bind(c.owner, c.key, String(now)).first<Pick<Row, "id" | "expires_at">>();
  return row ? { resumeId: row.id, expiresAt: new Date(row.expires_at).toISOString() } : null;
}

export async function getCheckpoint(c: CheckpointContext, id: string, now: number): Promise<Search | null> {
  const row = await c.db.prepare("SELECT iv,ciphertext,expires_at FROM search_checkpoint " +
    "WHERE owner_id=? AND mailbox_key=? AND id=? AND expires_at>?")
    .bind(c.owner, c.key, id, String(now)).first<Row>();
  if (!row) return null;
  try {
    const raw = await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes(row.iv), additionalData: aad(c, id, row.expires_at) },
      await vaultKey(c.secret), bytes(row.ciphertext));
    const search: unknown = JSON.parse(new TextDecoder().decode(raw));
    if (isSearchInput(search)) return search;
  } catch { /* Damaged or misplaced data cannot be replayed. */ }
  throw new Error("Saved search could not be opened.");
}

export async function dropCheckpoint(c: CheckpointContext, id: string) {
  await c.db.prepare("DELETE FROM search_checkpoint WHERE owner_id=? AND mailbox_key=? AND id=?")
    .bind(c.owner, c.key, id).run();
}

export async function saveCheckpoint(c: CheckpointContext, search: Search, now: number) {
  if (!isSearchInput(search)) return null;
  const raw = encoder.encode(JSON.stringify(search));
  if (raw.length > MAX_SEARCH_BYTES) return null;
  const id = crypto.randomUUID();
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const expires = now + LIFETIME_MS;
  const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: aad(c, id, expires) }, await vaultKey(c.secret), raw);
  // A read admitted before a disconnect must not recreate saved searches after it
  // returns. Tie the write to the vault record that admitted the read.
  let query = "INSERT INTO search_checkpoint(owner_id,id,mailbox_key,iv,ciphertext,expires_at,updated_at) SELECT ?,?,?,?,?,?,?";
  const values = [c.owner, id, c.key, base64(iv), base64(new Uint8Array(data)), String(expires), String(now)];
  if (c.credentialIv !== undefined) {
    query += " WHERE EXISTS (SELECT 1 FROM yahoo_credentials WHERE owner_id=? AND iv=?)";
    values.push(c.owner, c.credentialIv);
  }
  const insert = c.db.prepare(query).bind(...values);
  const pruneExpired = c.db.prepare("DELETE FROM search_checkpoint WHERE expires_at<=?").bind(String(now));
  const limitOwner = c.db.prepare("DELETE FROM search_checkpoint WHERE owner_id=? AND id NOT IN (" +
    "SELECT id FROM search_checkpoint WHERE owner_id=? ORDER BY updated_at DESC,rowid DESC LIMIT 8)").bind(c.owner, c.owner);
  const writes = [insert, pruneExpired, limitOwner];
  if (c.db.batch) await c.db.batch(writes);
  else for (const statement of writes) await statement.run();
  if (c.credentialIv === undefined) return id;
  const saved = await c.db.prepare("SELECT 1 AS present FROM search_checkpoint WHERE owner_id=? AND id=? AND mailbox_key=?")
    .bind(c.owner, id, c.key).first();
  return saved ? id : null;
}
