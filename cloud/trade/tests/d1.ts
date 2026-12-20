/// <reference types="node" />
import { readFileSync, readdirSync } from "node:fs";
import type { DatabaseSync as Database } from "node:sqlite";

// Vite does not resolve node:sqlite, so load it through the process.
const { DatabaseSync } = process.getBuiltinModule(
  "node:sqlite",
) as typeof import("node:sqlite");

class Statement {
  constructor(
    private db: Database,
    private sql: string,
    private args: unknown[] = [],
  ) {}
  bind(...args: unknown[]) {
    return new Statement(this.db, this.sql, args);
  }
  private get prepared() {
    return this.db.prepare(this.sql);
  }
  async first() {
    return this.prepared.get(...(this.args as never[])) ?? null;
  }
  async all() {
    return { results: this.prepared.all(...(this.args as never[])) };
  }
  async run() {
    const r = this.prepared.run(...(this.args as never[]));
    return { meta: { changes: Number(r.changes) } };
  }
  /** As in D1, a batched statement reports both rows and changes. */
  async inBatch() {
    return /^\s*SELECT/i.test(this.sql) ? this.all() : this.run();
  }
}

/** The small part of D1 the Worker uses, on an in-memory SQLite with our migrations. */
export function testDb(): D1Database {
  const db = new DatabaseSync(":memory:");
  const dir = new URL("../migrations/", import.meta.url);
  for (const f of readdirSync(dir).sort()) db.exec(readFileSync(new URL(f, dir), "utf8"));
  db.exec(readFileSync(new URL("../scripts/seed-local.sql", import.meta.url), "utf8"));
  return {
    prepare: (sql: string) => new Statement(db, sql),
    batch: async (statements: Statement[]) => {
      const out = [];
      for (const s of statements) out.push(await s.inBatch());
      return out;
    },
  } as unknown as D1Database;
}
