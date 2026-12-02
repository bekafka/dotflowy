/**
 * D1 migrations on the Bun host. The app's `migrations/*.sql` were written for
 * `wrangler d1 migrations apply`; they are plain multi-statement SQL, so the
 * same files apply here. Applied file names are recorded in
 * `_selfhost_migrations` (wrangler's own bookkeeping table is not reused).
 */

import { Database } from "bun:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

export function runMigrations(database: Database, dir: string): void {
  database.exec(
    `CREATE TABLE IF NOT EXISTS _selfhost_migrations (
       name TEXT PRIMARY KEY,
       applied_at INTEGER NOT NULL
     )`,
  );
  const applied = new Set(
    (
      database.prepare("SELECT name FROM _selfhost_migrations").all() as {
        name: string;
      }[]
    ).map((row) => row.name),
  );

  const files = readdirSync(dir)
    .filter((name) => name.endsWith(".sql"))
    .sort();

  let count = 0;
  for (const file of files) {
    if (applied.has(file)) continue;
    const sql = readFileSync(join(dir, file), "utf8");
    database.transaction(() => {
      database.exec(sql);
      database
        .prepare("INSERT INTO _selfhost_migrations (name, applied_at) VALUES (?, ?)")
        .run(file, Date.now());
    })();
    count++;
    console.log(`[migrate] applied ${file}`);
  }
  console.log(
    count === 0
      ? `[migrate] up to date (${files.length} migrations)`
      : `[migrate] applied ${count}/${files.length}`,
  );
}
