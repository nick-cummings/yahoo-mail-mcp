import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { VaultDB } from "./vault.ts";

// Reusing an existing database models separate D1 bindings to the same storage.
export function testDatabase(existing?: DatabaseSync) {
  const sql = existing ?? new DatabaseSync(":memory:");
  if (!existing) {
    const dir = new URL("../drizzle/", import.meta.url);
    for (const name of readdirSync(dir).filter(name => name.endsWith(".sql")).sort()) {
      sql.exec(readFileSync(new URL(name, dir), "utf8"));
    }
  }
  const statements = new WeakMap<object, () => unknown>();
  const DB: VaultDB = {
    async batch(batch) {
      sql.exec("BEGIN");
      try {
        const results = batch.map(statement => statements.get(statement)!());
        sql.exec("COMMIT");
        return results;
      } catch (error) {
        sql.exec("ROLLBACK");
        throw error;
      }
    },
    prepare(query) {
      const stmt = sql.prepare(query);
      let bindings: string[] = [];
      const handle = {
        bind(...values: string[]) {
          bindings = values;
          return handle;
        },
        async first<T>() {
          await Promise.resolve();
          return (stmt.get(...bindings) ?? null) as T | null;
        },
        async run() {
          await Promise.resolve();
          return stmt.run(...bindings);
        },
      };
      statements.set(handle, () => stmt.run(...bindings));
      return handle;
    },
  };
  return { DB, sql };
}
