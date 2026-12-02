/**
 * Dump a stable, comparable schema for a set of sqlite files.
 *
 *   bun tools/schema-dump.ts data/app.db data/dos/UserOutlineDO/*.db > mine.json
 *
 * Output: { "<file>": [ { type, name, sql } ... ] } with whitespace collapsed,
 * so two dumps can be diffed byte-for-byte. Bookkeeping tables that only exist
 * to record which migrations ran (`d1_migrations`, `_selfhost_migrations`) are
 * dropped: they are runtime metadata, not app schema.
 */

import { Database } from "bun:sqlite";

const IGNORED = new Set(["d1_migrations", "_selfhost_migrations"]);

const paths = process.argv.slice(2);
if (paths.length === 0) {
  console.error("usage: bun tools/schema-dump.ts <db> [db...]");
  process.exit(2);
}

const out: Record<string, { type: string; name: string; sql: string }[]> = {};
for (const path of paths.sort()) {
  const db = new Database(path, { readonly: true });
  const rows = db
    .prepare(
      `SELECT type, name, sql FROM sqlite_master
       WHERE name NOT LIKE 'sqlite_%' AND sql IS NOT NULL
       ORDER BY type, name`,
    )
    .all() as { type: string; name: string; sql: string }[];
  db.close();
  out[path] = rows
    .filter((row) => !IGNORED.has(row.name))
    .map((row) => ({
      type: row.type,
      name: row.name,
      sql: row.sql.replace(/\s+/g, " ").trim(),
    }));
}

console.log(JSON.stringify(out, null, 2));
