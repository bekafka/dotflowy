/**
 * Canonical schema shape of one or more SQLite databases, for comparing a
 * self-hosted database against the workerd reference database table by table.
 *
 *   bun tools/schema-shape.ts data/app.db [more.db ...]
 *
 * Output is a single `{table: {columns, indexes}}` object — no file names, so
 * two dumps diff cleanly even though miniflare names its files by hash. The
 * shape covers what the app depends on: table name, every column's
 * name/type/notnull/pk/default, and user-created index definitions.
 *
 * Excluded as runtime bookkeeping, not application schema: `d1_migrations`,
 * `_selfhost_migrations`, miniflare's `_cf_METADATA` and `__miniflare_*`.
 */
import { Database } from "bun:sqlite";

const IGNORED = new Set(["d1_migrations", "_selfhost_migrations"]);
const IGNORED_PREFIXES = ["_cf_", "__miniflare"];

const skip = (name: string): boolean =>
  IGNORED.has(name) || IGNORED_PREFIXES.some((prefix) => name.startsWith(prefix));

const files = process.argv.slice(2);
if (files.length === 0) {
  console.error("usage: bun tools/schema-shape.ts <db> [db...]");
  process.exit(2);
}

const collapse = (sql: string): string => sql.replace(/\s+/g, " ").trim();

type Shape = { columns: string[]; indexes: string[] };
const dump: Record<string, Shape> = {};

for (const file of files) {
  const db = new Database(file, { readonly: true });
  const tables = db
    .prepare(
      "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
    )
    .all() as Array<{ name: string }>;

  for (const { name } of tables) {
    if (skip(name)) continue;
    const shape: Shape = {
      columns: (
        db
          .prepare(`PRAGMA table_info("${name.replaceAll('"', '""')}")`)
          .all() as Array<{
          name: string;
          type: string;
          notnull: number;
          pk: number;
          dflt_value: string | null;
        }>
      )
        .map(
          (c) =>
            `${c.name} ${c.type} notnull=${c.notnull} pk=${c.pk} default=${c.dflt_value}`,
        )
        .sort(),
      indexes: (
        db
          .prepare(
            "SELECT name, sql FROM sqlite_schema WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL",
          )
          .all(name) as Array<{ name: string; sql: string }>
      )
        .map((i) => collapse(i.sql))
        .sort(),
    };
    const seen = dump[name];
    if (seen && JSON.stringify(seen) !== JSON.stringify(shape)) {
      console.error(`table "${name}" has two different shapes across the given files`);
      process.exit(1);
    }
    dump[name] = shape;
  }
  db.close();
}

const sorted: Record<string, Shape> = {};
for (const key of Object.keys(dump).sort()) sorted[key] = dump[key]!;
console.log(JSON.stringify(sorted, null, 2));
