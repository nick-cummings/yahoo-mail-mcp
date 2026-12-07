interface VaultStatement {
  bind(...values: string[]): VaultStatement;
  first<T>(): Promise<T | null>;
  run(): Promise<unknown>;
}

export interface VaultDB {
  batch?(statements: VaultStatement[]): Promise<unknown>;
  prepare(sql: string): VaultStatement;
}

interface Credentials {
  YAHOO_EMAIL: string;
  YAHOO_APP_PASSWORD: string;
}

export function normalizeCredentials(email: unknown, password: unknown): Credentials {
  const invalidEmail = () => new Error("Enter a valid Yahoo-hosted email address.");
  if (typeof email !== "string" || email.length > 320) throw invalidEmail();
  const address = email.trim().toLowerCase();
  const components = address.split("@");
  const [local, domain] = components;
  if (components.length !== 2 || !local || local.length > 64 || address.length > 254 ||
      !/^[a-z0-9!#$%&'*+/=?^_`{|}~.-]+$/.test(local) || local.startsWith(".") || local.endsWith(".") ||
      local.includes("..") || !domain.includes(".") ||
      domain.split(".").some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) {
    throw invalidEmail();
  }
  if (typeof password !== "string" || password.length > 512) throw new Error("Enter a Yahoo app password.");
  const appPassword = password.replace(/\s/g, "");
  if (!/^[\x21-\x7e]{12,128}$/.test(appPassword)) throw new Error("Enter a Yahoo app password.");
  return { YAHOO_EMAIL: address, YAHOO_APP_PASSWORD: appPassword };
}

function checkOwner(userId: string) {
  if (typeof userId !== "string" || !userId || userId.length > 512 || /[\s\x00-\x1f\x7f]/.test(userId)) {
    throw new Error("Sign in to manage this mailbox.");
  }
}

export function bytes(value: string) {
  return Uint8Array.from(atob(value), character => character.charCodeAt(0));
}

export function base64(value: Uint8Array) {
  return btoa(String.fromCharCode(...value));
}

export async function vaultKey(key: string) {
  if (typeof key !== "string" || !/^[A-Za-z0-9+/]{43}=$/.test(key)) {
    throw new Error("Mailbox encryption is unavailable.");
  }
  return crypto.subtle.importKey("raw", bytes(key), "AES-GCM", false, ["encrypt", "decrypt"]);
}

function ownerContext(userId: string) {
  return new TextEncoder().encode(JSON.stringify(["yahoo-mail-cleanup", "credentials", 1, userId]));
}

export async function saveCredentials(db: VaultDB, key: string, userId: string, email: unknown, password: unknown) {
  checkOwner(userId);
  const credentials = normalizeCredentials(email, password);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plaintext = new TextEncoder().encode(JSON.stringify(credentials));
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: ownerContext(userId), tagLength: 128 },
    await vaultKey(key), plaintext,
  );
  await db.prepare(
    "INSERT INTO yahoo_credentials (owner_id, iv, ciphertext) VALUES (?, ?, ?) " +
    "ON CONFLICT(owner_id) DO UPDATE SET iv = excluded.iv, ciphertext = excluded.ciphertext"
  ).bind(userId, base64(iv), base64(new Uint8Array(ciphertext))).run();
}

export async function loadCredentialRecord(db: VaultDB, key: string, userId: string): Promise<{mailbox:Credentials, iv:string} | null> {
  checkOwner(userId);
  const row = await db.prepare("SELECT iv, ciphertext FROM yahoo_credentials WHERE owner_id = ?")
    .bind(userId).first<{ iv: string; ciphertext: string }>();
  if (!row) return null;
  try {
    const plaintext = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: bytes(row.iv), additionalData: ownerContext(userId), tagLength: 128 },
      await vaultKey(key), bytes(row.ciphertext),
    );
    const credentials = JSON.parse(new TextDecoder().decode(plaintext));
    return {mailbox:normalizeCredentials(credentials.YAHOO_EMAIL, credentials.YAHOO_APP_PASSWORD), iv:row.iv};
  } catch {
    throw new Error("Stored mailbox credentials could not be opened.");
  }
}

export async function loadCredentials(db: VaultDB, key: string, userId: string): Promise<Credentials | null> {
  return (await loadCredentialRecord(db,key,userId))?.mailbox ?? null;
}

export async function hasCredentials(db: VaultDB, userId: string): Promise<boolean> {
  checkOwner(userId);
  const row = await db.prepare("SELECT 1 AS found FROM yahoo_credentials WHERE owner_id = ?")
    .bind(userId).first<{ found: number }>();
  return row !== null;
}

export async function clearCredentials(db: VaultDB, userId: string): Promise<void> {
  checkOwner(userId);
  await db.prepare("DELETE FROM yahoo_credentials WHERE owner_id = ?").bind(userId).run();
}


export async function disconnectMailbox(db:VaultDB,userId:string) {
  checkOwner(userId);
  const forget = db.prepare("DELETE FROM yahoo_credentials WHERE owner_id=?").bind(userId);
  const purge = db.prepare("DELETE FROM search_checkpoint WHERE owner_id=?").bind(userId);
  if (db.batch) await db.batch([forget,purge]);
  else {
    await forget.run();
    await purge.run();
  }
}
