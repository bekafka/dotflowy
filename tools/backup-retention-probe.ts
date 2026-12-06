/**
 * Retention check for the Bun host's stand-in for an R2 lifecycle rule
 * (host/backup-retention.ts). Runs against a throwaway directory, needs no
 * server: `bun tools/backup-retention-probe.ts`.
 *
 * What it pins down, in the order the assertions run:
 *   - a snapshot older than the window is deleted, one inside it is kept
 *   - the decision comes from the date in the key, not the file mtime (a fresh
 *     mtime on an old key must still expire)
 *   - a file that is not `<date>.json` is left alone and counted as skipped
 *   - a user directory emptied by the purge is removed, a directory that still
 *     holds something is not, and a directory that was already empty (a deleted
 *     account's leftovers) is swept too
 */

import { mkdirSync, mkdtempSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  BACKUP_RETENTION_DAYS,
  backupDate,
  purgeExpiredBackups,
  retentionCutoff,
  utcDateKey,
} from "../host/backup-retention";

const DAY_MS = 86_400_000;
const NOW = Date.UTC(2026, 11, 7, 9, 0, 0); // 2026-12-07T09:00Z
const dataDir = mkdtempSync(join(tmpdir(), "retention-"));
const bucket = join(dataDir, "backups", "backups");
const results: { name: string; ok: boolean; detail: string }[] = [];

function check(name: string, ok: boolean, detail: string): void {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}: ${detail}`);
}

function write(doName: string, key: string): string {
  const dir = join(bucket, doName);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, key);
  writeFileSync(file, JSON.stringify({ version: 2, nodes: [] }));
  return file;
}

const exists = (file: string): boolean => statSync(file, { throwIfNoEntry: false }) !== undefined;

check(
  "cutoff is 30 days back",
  retentionCutoff(NOW) === "2026-11-07",
  `cutoff ${retentionCutoff(NOW)}, BACKUP_RETENTION_DAYS=${BACKUP_RETENTION_DAYS}`,
);
check(
  "date comes out of the key",
  backupDate("backups/default/2026-12-07.json") === "2026-12-07",
  `parsed ${backupDate("backups/default/2026-12-07.json")}`,
);
check("unknown names have no date", backupDate("backups/default/notes.txt") === undefined, "notes.txt → undefined");

const oldKey = "2026-10-01.json"; // 67 days old
const edgeKey = "2026-11-07.json"; // exactly on the cutoff: kept
const freshKey = utcDateKey(NOW) + ".json"; // today
const oldFile = write("default", oldKey);
const edgeFile = write("default", edgeKey);
const freshFile = write("default", freshKey);
const strayFile = write("default", "manual-export.json");
// The old key must expire even though its mtime is now: the mtime says nothing.
utimesSync(oldFile, new Date(NOW), new Date(NOW));

const result = await purgeExpiredBackups(dataDir, NOW);
check("old snapshot deleted", !exists(oldFile), `${oldKey} ${exists(oldFile) ? "still there" : "gone"}`);
check("cutoff-day snapshot kept", exists(edgeFile), `${edgeKey} ${exists(edgeFile) ? "kept" : "deleted"}`);
check("today's snapshot kept", exists(freshFile), `${freshKey} ${exists(freshFile) ? "kept" : "deleted"}`);
check("unrecognised file untouched", exists(strayFile), "manual-export.json kept");
check(
  "counters add up",
  result.deleted === 1 && result.kept === 2 && result.skipped === 1,
  `deleted ${result.deleted}, kept ${result.kept}, skipped ${result.skipped}`,
);

// A user whose every snapshot expired leaves an empty directory behind.
write("gone-user", "2026-09-01.json");
await purgeExpiredBackups(dataDir, NOW);
check(
  "emptied user directory removed",
  statSync(join(bucket, "gone-user"), { throwIfNoEntry: false }) === undefined,
  "gone-user/ gone",
);
check(
  "non-empty user directory kept",
  statSync(join(bucket, "default"), { throwIfNoEntry: false }) !== undefined,
  "default/ still there",
);

// An account deletion empties a user's directory but leaves it; the next daily
// pass is what makes `ls data/backups/backups/` honest again.
mkdirSync(join(bucket, "ghost"), { recursive: true });
await purgeExpiredBackups(dataDir, NOW);
check(
  "pre-existing empty directory swept",
  statSync(join(bucket, "ghost"), { throwIfNoEntry: false }) === undefined,
  "ghost/ gone",
);

// Nothing to purge is not an error, and a missing directory is not either.
const clean = await purgeExpiredBackups(dataDir, NOW);
check("second pass is a no-op", clean.deleted === 0, `deleted ${clean.deleted}`);
const emptyDir = mkdtempSync(join(tmpdir(), "retention-empty-"));
const missing = await purgeExpiredBackups(emptyDir, NOW);
check(
  "missing backups dir tolerated",
  missing.deleted === 0 && missing.kept === 0,
  "no throw, nothing counted",
);

const failed = results.filter((r) => !r.ok);
console.log(
  failed.length === 0
    ? `\nRETENTION: ALL PASS (${results.length} checks)`
    : `\nRETENTION: ${failed.length} FAILED of ${results.length}`,
);
process.exit(failed.length === 0 ? 0 : 1);
